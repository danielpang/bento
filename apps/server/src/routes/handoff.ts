import { zValidator } from "@hono/zod-validator";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { Hono, type MiddlewareHandler } from "hono";
import { z } from "zod";
import { agentRuns, featureMessages, features, projects, type Db } from "@bento/db";
import { getAccessibleFeature } from "../access.js";
import type { AppContext } from "../context.js";
import { HandoffRefused } from "../handoff/archive.js";
import { AGENT_WORKING, cardRefusal, handoffPlan, prepareExport } from "../handoff/export.js";
import { checkHandoff, checkInput, importHandoff } from "../handoff/import.js";
import { CARD_MOVING, HANDOFF_STALE, MOVE_LOCK_MS, moveLocked } from "../handoff/lock.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";
import { ACTIVE_RUN_STATUSES } from "../orchestrator/start-run.js";

const label = z.string().trim().min(1).max(200);
const exportBody = z.object({
  handoffId: z.string().uuid(),
  destination: label.optional(),
  fullBundle: z.array(z.string().max(64)).max(50).default([]),
});
const handoverBody = z.object({ handoffId: z.string().uuid(), destination: label.optional() });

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
    .post("/check", zValidator("json", checkInput), async (c) => {
      return c.json(await checkHandoff(ctx, c.req.valid("json")));
    })
    .post("/import", async (c) => {
      const body = c.req.raw.body;
      if (!body) return c.json({ error: "The archive is empty.", code: "HANDOFF_INVALID" }, 400);
      try {
        // The cast bridges Node's two ReadableStream declarations.
        const result = await importHandoff(ctx, body as unknown as ReadableStream<Uint8Array>);
        if (!result.alreadyHere) {
          ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: result.projectId, featureId: result.featureId });
        }
        return c.json(result, result.alreadyHere ? 200 : 201);
      } catch (err) {
        if (err instanceof HandoffRefused) return c.json({ error: err.message, code: err.code }, err.code === "HANDOFF_INVALID" ? 400 : 409);
        console.warn("a card could not be taken from another machine:", err);
        const message = err instanceof Error ? err.message : String(err);
        return c.json({ error: `Could not set the card up here: ${message}`, code: "IMPORT_FAILED" }, 500);
      }
    });
}

function localOnly(ctx: AppContext): MiddlewareHandler {
  return async (c, next) => {
    if (ctx.env.BENTO_MODE !== "local") return c.json({ error: "not found" }, 404);
    await next();
  };
}

async function activeRun(db: Db, featureId: string): Promise<string | null> {
  const [row] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  return row?.id ?? null;
}

/** A run or a message that arrived after the lock was last renewed. */
async function usedSince(db: Db, featureId: string, since: Date): Promise<boolean> {
  const [run] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), gt(agentRuns.queuedAt, since)))
    .limit(1);
  if (run || (await activeRun(db, featureId))) return true;
  const [message] = await db
    .select({ id: featureMessages.id })
    .from(featureMessages)
    .where(and(eq(featureMessages.featureId, featureId), gt(featureMessages.createdAt, since)))
    .limit(1);
  return Boolean(message);
}

/** Every active run is a held agent waiting for its next message. */
async function heldOnly(ctx: AppContext, featureId: string): Promise<boolean> {
  const rows = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)));
  return rows.length > 0 && rows.every((r) => ctx.bus.runTurn(r.id) === "waiting");
}

async function unlock(db: Db, featureId: string, handoffId: string): Promise<void> {
  await db
    .update(features)
    .set({ movingSince: null })
    .where(and(eq(features.id, featureId), eq(features.handoffId, handoffId)));
}
