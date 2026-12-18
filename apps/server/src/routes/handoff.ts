import { zValidator } from "@hono/zod-validator";
import { and, asc, eq, gt, inArray, isNull, or } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { rm } from "node:fs/promises";
import { type Context } from "hono";
import { features, projectSessions, projects, type Db } from "@bento/db";
import { canAccessProject, getAccessibleFeature } from "../access.js";
import type { AppContext } from "../context.js";
import { getBetaTester } from "../feature-flags.js";
import { HandoffRefused } from "../handoff/archive.js";
import { AGENT_WORKING, cardRefusal, handoffPlan, prepareExport } from "../handoff/export.js";
import { applyCard, checkHandoff, checkInput, readAnyArchive } from "../handoff/import.js";
import { prepareWorkstreamExport, workstreamCards, workstreamPlan, workstreamRefusal } from "../handoff/workstream-export.js";
import { applyWorkstream, checkWorkstream, discardWorkstream, workstreamCheckInput } from "../handoff/workstream-import.js";
import { CARD_MOVING, HANDOFF_STALE, MOVE_LOCK_MS, activeRun, heldOnly, moveLocked, usedSince } from "../handoff/lock.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";

const label = z.string().trim().min(1).max(200);
const exportBody = z.object({
  handoffId: z.string().uuid(),
  destination: label.optional(),
  fullBundle: z.array(z.string().max(64)).max(50).default([]),
});
const handoverBody = z.object({ handoffId: z.string().uuid(), destination: label.optional() });
const arrivedBody = z.object({ kind: z.enum(["card", "workstream"]), id: z.string().uuid(), handoffId: z.string().uuid() });
const discardBody = z.object({ kind: z.literal("workstream"), sessionId: z.string().uuid(), handoffId: z.string().uuid(), source: label });

const WORKING_MESSAGE = "The agent is in the middle of a turn. The card moves when the turn ends, or stop the agent first.";

/**
 * Moving a card between two local servers, which never call each other: the
 * client reads the export here and writes it to the other machine's import.
 * Local mode only, and outside the tenant transaction because an export
 * streams for as long as its repositories take.
 */
export function featureHandoffRoutes(ctx: AppContext) {
  return new Hono()
    .use("/:id/handoff/*", localOnly(ctx))
    .use("/:id/handoff", localOnly(ctx))
    .get("/:id/handoff", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const [project] = await ctx.db.select().from(projects).where(eq(projects.id, feature.projectId));
      const working = (await activeRun(ctx.db, feature.id)) !== null && !(await heldOnly(ctx, feature.id));
      return c.json(await handoffPlan(ctx, feature, project!, working));
    })
    .post("/:id/handoff/export", zValidator("json", exportBody), async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const [project] = await ctx.db.select().from(projects).where(eq(projects.id, feature.projectId));
      const refusal = cardRefusal(ctx, feature, project!);
      if (refusal) return c.json({ error: refusal, code: "CANNOT_MOVE" }, 409);

      // A held agent lets go and keeps its session; one mid turn is left alone.
      const released = await releaseHeldRuns(ctx, feature.id);
      if (released !== "idle") return c.json({ error: WORKING_MESSAGE, code: AGENT_WORKING }, 409);

      const locked = await ctx.db.transaction(async (tx) => {
        const [card] = await tx.select().from(features).where(eq(features.id, feature.id)).for("update");
        if (!card) return "gone" as const;
        if (card.movedTo) return "moved" as const;
        if (moveLocked(card) && card.handoffId !== body.handoffId) return "moving" as const;
        if (await activeRun(tx as unknown as Db, card.id)) return "working" as const;
        const [row] = await tx
          .update(features)
          .set({ movingSince: new Date(), handoffId: body.handoffId })
          .where(eq(features.id, card.id))
          .returning();
        return row!;
      });
      if (locked === "gone") return c.json({ error: "not found" }, 404);
      if (locked === "moved") return c.json({ error: `This card is already on ${feature.movedTo ?? "another machine"}.`, code: "CANNOT_MOVE" }, 409);
      if (locked === "moving") return c.json({ error: "This card is already moving to another machine.", code: CARD_MOVING }, 409);
      if (locked === "working") return c.json({ error: WORKING_MESSAGE, code: AGENT_WORKING }, 409);

      try {
        const prepared = await prepareExport(ctx, locked, {
          handoffId: body.handoffId,
          fullBundle: new Set(body.fullBundle),
          label: body.destination ?? null,
        });
        return new Response(prepared.stream, {
          headers: { "content-type": "application/octet-stream", "x-bento-handoff": body.handoffId },
        });
      } catch (err) {
        await unlock(ctx.db, feature.id, body.handoffId);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not save the card's work: ${message}`, code: "EXPORT_FAILED" }, 500);
      }
    })
    .post("/:id/handoff/complete", zValidator("json", handoverBody), async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const done = await ctx.db.transaction(async (tx) => {
        const [card] = await tx.select().from(features).where(eq(features.id, feature.id)).for("update");
        if (!card || card.handoffId !== body.handoffId) return "unknown" as const;
        if (card.movedTo) return card.movedTo;
        if (!card.movingSince) return "unknown" as const;
        // A lock that lapsed while the other machine set the card up let work start here again.
        if (await usedSince(tx as unknown as Db, card.id, card.movingSince)) return "stale" as const;
        const movedTo = body.destination ?? "another machine";
        await tx.update(features).set({ movingSince: null, movedTo, movedAt: new Date() }).where(eq(features.id, card.id));
        return movedTo;
      });
      if (done === "unknown") return c.json({ error: "This card is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      if (done === "stale") {
        await unlock(ctx.db, feature.id, body.handoffId);
        return c.json({ error: "This card was used here again before the move finished, so it stays here.", code: HANDOFF_STALE }, 409);
      }
      ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: feature.projectId, featureId: feature.id });
      return c.json({ movedTo: done });
    })
    .post("/:id/handoff/keep", zValidator("json", handoverBody), async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      // Only a lock still held is kept: one that lapsed may already have let work start.
      const [kept] = await ctx.db
        .update(features)
        .set({ movingSince: new Date() })
        .where(
          and(
            eq(features.id, feature.id),
            eq(features.handoffId, body.handoffId),
            isNull(features.movedTo),
            gt(features.movingSince, new Date(Date.now() - MOVE_LOCK_MS)),
          ),
        )
        .returning({ id: features.id });
      if (!kept) return c.json({ error: "This card is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      return c.json({ kept: true });
    })
    .post("/:id/handoff/cancel", zValidator("json", handoverBody), async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      await unlock(ctx.db, feature.id, body.handoffId);
      return c.json({ cancelled: true });
    });
}

export function handoffRoutes(ctx: AppContext) {
  return new Hono()
    .use("*", localOnly(ctx))
    .post("/check", async (c) => {
      const raw: unknown = await c.req.json().catch(() => null);
      const kind = (raw as { plan?: { kind?: unknown } } | null)?.plan?.kind;
      if (kind === "workstream") {
        const parsed = workstreamCheckInput.safeParse(raw);
        if (!parsed.success) return c.json({ error: "The plan is not one this machine reads.", code: "HANDOFF_INVALID" }, 400);
        return c.json(await checkWorkstream(ctx, parsed.data));
      }
      const parsed = checkInput.safeParse(raw);
      if (!parsed.success) return c.json({ error: "The plan is not one this machine reads.", code: "HANDOFF_INVALID" }, 400);
      return c.json(await checkHandoff(ctx, parsed.data));
    })
    .post("/import", async (c) => {
      const body = c.req.raw.body;
      if (!body) return c.json({ error: "The archive is empty.", code: "HANDOFF_INVALID" }, 400);
      try {
        // The cast bridges Node's two ReadableStream declarations.
        const read = await readAnyArchive(body as unknown as ReadableStream<Uint8Array>);
        try {
          const result = read.kind === "workstream" ? await applyWorkstream(ctx, read.staged) : { kind: "card" as const, ...(await applyCard(ctx, read.staged)) };
          if (!result.alreadyHere) {
            ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: result.projectId, featureId: result.featureId });
          }
          return c.json(result, result.alreadyHere ? 200 : 201);
        } finally {
          await rm(read.staged.dir, { recursive: true, force: true });
        }
      } catch (err) {
        if (err instanceof HandoffRefused) return c.json({ error: err.message, code: err.code }, err.code === "HANDOFF_INVALID" ? 400 : 409);
        console.warn("a move could not be taken from another machine:", err);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not set it up here: ${message}`, code: "IMPORT_FAILED" }, 500);
      }
    })
    // Asked before a source is told a move it did not see finish is done.
    .post("/arrived", zValidator("json", arrivedBody), async (c) => {
      const body = c.req.valid("json");
      const table = body.kind === "card" ? features : projectSessions;
      const [row] = await ctx.db
        .select({ projectId: table.projectId })
        .from(table)
        .where(and(eq(table.id, body.id), eq(table.handoffId, body.handoffId), isNull(table.movedTo)))
        .limit(1);
      return c.json({ arrived: Boolean(row && (await canAccessProject(ctx, c, row.projectId))) });
    })
    .post("/discard", zValidator("json", discardBody), async (c) => {
      const body = c.req.valid("json");
      const [session] = await ctx.db.select().from(projectSessions).where(eq(projectSessions.id, body.sessionId)).limit(1);
      if (!session || !(await canAccessProject(ctx, c, session.projectId))) return c.json({ error: "not found" }, 404);
      const outcome = await discardWorkstream(ctx, body);
      if (outcome === "unknown") return c.json({ error: "This workstream did not arrive under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      if (outcome === "used") return c.json({ error: "This workstream was used here since it arrived, so it stays here.", code: "HANDOFF_USED" }, 409);
      ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: session.projectId, featureId: session.featureId });
      return c.json({ discarded: true });
    });
}

/**
 * Moving a workstream (a project chat, its coordinator card and its threads)
 * as one, under the same rules as a card. Beta, like the chat itself.
 */
export function workstreamHandoffRoutes(ctx: AppContext) {
  const base = "/:id/chat/sessions/:sessionId/handoff";
  return new Hono()
    .use(`${base}/*`, localOnly(ctx))
    .use(base, localOnly(ctx))
    .get(base, async (c) => {
      const found = await accessibleSession(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const cards = await workstreamCards(ctx.db, found.session);
      const working = async (id: string) => (await activeRun(ctx.db, id)) !== null && !(await heldOnly(ctx, id));
      return c.json(await workstreamPlan(ctx, found.session, cards, found.project, working));
    })
    .post(`${base}/export`, zValidator("json", exportBody), async (c) => {
      const found = await accessibleSession(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const cards = await workstreamCards(ctx.db, found.session);
      const refusal = workstreamRefusal(ctx, found.session, cards, found.project);
      if (refusal) return c.json({ error: refusal, code: "CANNOT_MOVE" }, 409);
      for (const card of cards) {
        if ((await releaseHeldRuns(ctx, card.id)) !== "idle") return c.json({ error: workingMessage(card, found.session), code: AGENT_WORKING }, 409);
      }

      const locked = await ctx.db.transaction(async (tx) => {
        const db = tx as unknown as Db;
        const [session] = await db.select().from(projectSessions).where(eq(projectSessions.id, found.session.id)).for("update");
        if (!session) return { refused: "gone" as const };
        if (session.movedTo) return { refused: "moved" as const };
        const rows = await lockCards(db, session);
        for (const card of rows) {
          if (card.movedTo) return { refused: "moved" as const };
          if (moveLocked(card) && card.handoffId !== body.handoffId) return { refused: "moving" as const };
          if (await activeRun(db, card.id)) return { refused: "working" as const, card };
        }
        const now = new Date();
        await db.update(features).set({ movingSince: now, handoffId: body.handoffId }).where(inArray(features.id, rows.map((r) => r.id)));
        const [updated] = await db.update(projectSessions).set({ handoffId: body.handoffId }).where(eq(projectSessions.id, session.id)).returning();
        return { session: updated!, cards: await workstreamCards(db, updated!) };
      });
      if ("refused" in locked) {
        if (locked.refused === "gone") return c.json({ error: "not found" }, 404);
        if (locked.refused === "moved") return c.json({ error: "This workstream is already on another machine.", code: "CANNOT_MOVE" }, 409);
        if (locked.refused === "moving") return c.json({ error: "This workstream is already moving to another machine.", code: CARD_MOVING }, 409);
        return c.json({ error: workingMessage(locked.card!, found.session), code: AGENT_WORKING }, 409);
      }

      try {
        const prepared = await prepareWorkstreamExport(ctx, locked.session, locked.cards, {
          handoffId: body.handoffId,
          fullBundle: new Set(body.fullBundle),
          label: body.destination ?? null,
        });
        return new Response(prepared.stream, {
          headers: { "content-type": "application/octet-stream", "x-bento-handoff": body.handoffId },
        });
      } catch (err) {
        await unlockSession(ctx.db, found.session, body.handoffId);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not save the workstream's work: ${message}`, code: "EXPORT_FAILED" }, 500);
      }
    })
    .post(`${base}/complete`, zValidator("json", handoverBody), async (c) => {
      const found = await accessibleSession(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const done = await ctx.db.transaction(async (tx) => {
        const db = tx as unknown as Db;
        const [session] = await db.select().from(projectSessions).where(eq(projectSessions.id, found.session.id)).for("update");
        if (!session || session.handoffId !== body.handoffId) return "unknown" as const;
        if (session.movedTo) return session.movedTo;
        const rows = await lockCards(db, session);
        for (const card of rows) {
          // A thread started after the lock was taken is work the archive does not hold.
          if (card.handoffId !== body.handoffId) return "stale" as const;
          if (!card.movingSince) return "unknown" as const;
          if (await usedSince(db, card.id, card.movingSince)) return "stale" as const;
        }
        const movedTo = body.destination ?? "another machine";
        const now = new Date();
        await db.update(features).set({ movingSince: null, movedTo, movedAt: now }).where(inArray(features.id, rows.map((r) => r.id)));
        await db.update(projectSessions).set({ movedTo, movedAt: now }).where(eq(projectSessions.id, session.id));
        return movedTo;
      });
      if (done === "unknown") return c.json({ error: "This workstream is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      if (done === "stale") {
        await unlockSession(ctx.db, found.session, body.handoffId);
        return c.json({ error: "This workstream was used here again before the move finished, so it stays here.", code: HANDOFF_STALE }, 409);
      }
      ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: found.project.id, featureId: found.session.featureId });
      return c.json({ movedTo: done });
    })
    .post(`${base}/keep`, zValidator("json", handoverBody), async (c) => {
      const found = await accessibleSession(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const kept = await ctx.db
        .update(features)
        .set({ movingSince: new Date() })
        .where(
          and(
            or(eq(features.projectSessionId, found.session.id), eq(features.id, found.session.featureId)),
            eq(features.handoffId, body.handoffId),
            isNull(features.movedTo),
            gt(features.movingSince, new Date(Date.now() - MOVE_LOCK_MS)),
          ),
        )
        .returning({ id: features.id });
      if (!kept.some((k) => k.id === found.session.featureId)) return c.json({ error: "This workstream is not moving under that handoff.", code: "HANDOFF_UNKNOWN" }, 409);
      return c.json({ kept: true });
    })
    .post(`${base}/cancel`, zValidator("json", handoverBody), async (c) => {
      const found = await accessibleSession(ctx, c);
      if (!found) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      await unlockSession(ctx.db, found.session, body.handoffId);
      return c.json({ cancelled: true });
    });
}

type SessionRow = typeof projectSessions.$inferSelect;

async function accessibleSession(ctx: AppContext, c: Context) {
  if (!(await getBetaTester(ctx, c))) return null;
  const projectId = c.req.param("id")!;
  if (!(await canAccessProject(ctx, c, projectId))) return null;
  const [session] = await ctx.db
    .select()
    .from(projectSessions)
    .where(and(eq(projectSessions.id, c.req.param("sessionId")!), eq(projectSessions.projectId, projectId)))
    .limit(1);
  const [project] = session ? await ctx.db.select().from(projects).where(eq(projects.id, projectId)) : [];
  return session && project ? { session, project } : null;
}

/** The chat's card and its threads, locked in id order so two moves never wait on each other. */
async function lockCards(db: Db, session: SessionRow) {
  return db
    .select()
    .from(features)
    .where(or(eq(features.projectSessionId, session.id), eq(features.id, session.featureId)))
    .orderBy(asc(features.id))
    .for("update");
}

function workingMessage(card: { id: string; title: string }, session: SessionRow): string {
  const who = card.id === session.featureId ? "The chat's agent" : `The agent of ${card.title}`;
  return `${who} is in the middle of a turn. The workstream moves when the turn ends, or stop that agent first.`;
}

async function unlockSession(db: Db, session: SessionRow, handoffId: string): Promise<void> {
  await db
    .update(features)
    .set({ movingSince: null })
    .where(and(or(eq(features.projectSessionId, session.id), eq(features.id, session.featureId)), eq(features.handoffId, handoffId), isNull(features.movedTo)));
}

function localOnly(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (ctx.env.BENTO_MODE !== "local" || !(await getBetaTester(ctx, c))) return c.json({ error: "not found" }, 404);
    await next();
  };
}

async function unlock(db: Db, featureId: string, handoffId: string): Promise<void> {
  await db
    .update(features)
    .set({ movingSince: null })
    .where(and(eq(features.id, featureId), eq(features.handoffId, handoffId)));
}
