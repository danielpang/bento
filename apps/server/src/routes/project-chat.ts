import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { Readable } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { ArtifactTooLarge } from "../artifact-store.js";
import { messageAttachments, stashRunInputs } from "../message-attachments.js";
import { z } from "zod";
import { agentCli, checkAgentPairing } from "@bento/core";
import { agentProfiles, agentRuns, features, pipelines, projectCoordinators, projectFiles, projectSessions, projects, stages } from "@bento/db";
import { canAccessProject } from "../access.js";
import type { AppContext } from "../context.js";
import { actor } from "../middleware/actor.js";
import { deferAfterCommit, deferOnRollback, respondAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";
import { UNKNOWN_AGENT, ownedProfile } from "../orchestrator/agent-switch.js";
import { sessionTitle } from "../orchestrator/session-card.js";
import { listProjectPullRequests, refreshProjectPullRequests } from "../orchestrator/project-pulls.js";
import {
  DEFAULT_MAX_THREADS,
  MAX_THREADS_LIMIT,
  MAX_UNATTENDED_TURNS,
  PROJECT_MEMORY_MAX,
  bareProfileFor,
  coordinatorOf,
  ensureCoordinator,
  listThreads,
  projectUsage,
  startThread,
  THREAD_BRIEF_MAX,
  THREAD_TITLE_MAX,
} from "../orchestrator/project-chat.js";
import {
  PROJECT_FILES_MAX,
  PROJECT_GOAL_MAX,
  PROJECT_LINKS_MAX,
  projectContext,
  projectFileKey,
  projectFileMaxBytes,
  projectFileName,
} from "../orchestrator/project-context.js";
import { enqueueRun } from "../orchestrator/queue.js";
import { driverForProject } from "../orchestrator/sandbox-driver.js";
import { NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "../orchestrator/start-run.js";
import { missingAgentTool, missingToolMessage } from "../tool-availability.js";

const agentChoice = z.object({ cli: agentCli, model: z.string().trim().min(1).max(200) });

const settings = z.object({
  coordinator: agentChoice.optional(),
  /** The chat whose agent `coordinator` changes. Without it only the default for a new chat changes. */
  session: z.string().uuid().optional(),
  /** Null: threads run on the coordinator's agent. */
  thread: agentChoice.nullable().optional(),
  instructions: z.string().max(8000).nullable().optional(),
  maxThreads: z.number().int().min(1).max(MAX_THREADS_LIMIT).optional(),
  goal: z.string().max(PROJECT_GOAL_MAX).nullable().optional(),
  memory: z.string().max(PROJECT_MEMORY_MAX).nullable().optional(),
  /** The memory the edit started from: refused when the coordinator wrote it since. */
  memoryBase: z.string().max(PROJECT_MEMORY_MAX).nullable().optional(),
  links: z
    .array(
      z.object({
        title: z.string().trim().max(120).default(""),
        url: z.string().trim().max(2000).url().refine((url) => /^https?:\/\//i.test(url), "A link starts with http:// or https://"),
      }),
    )
    .max(PROJECT_LINKS_MAX)
    .optional(),
});

/** The JSON form older clients send: the bytes as base64, so it is capped wherever it arrives. */
const LEGACY_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const legacyUpload = z.object({
  name: z.string().trim().min(1).max(180),
  mime: z.string().max(100).default("application/octet-stream"),
  data: z
    .string()
    .min(1)
    .max(Math.ceil(LEGACY_UPLOAD_MAX_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .refine((data) => data.length % 4 === 0, "The file is not base64"),
});

const personThread = z.object({
  session: z.string().uuid(),
  agentProfileId: z.string().uuid(),
  prompt: z.string().trim().min(1).max(THREAD_BRIEF_MAX),
  attachments: messageAttachments.optional(),
});

const uploadName = z.string().trim().min(1).max(180);
const uploadMime = z.string().trim().min(1).max(100).catch("application/octet-stream");

function tooLargeMessage(maxBytes: number): string {
  return `A file is at most ${Math.round(maxBytes / (1024 * 1024))} MB on this server.`;
}

const start = z.object({
  prompt: z.string().trim().min(1).max(20000),
  cli: agentCli.optional(),
  model: z.string().trim().min(1).max(200).optional(),
  attachments: messageAttachments.optional(),
  /** The first message opened with `/agent-<name>`: that agent takes it as a thread. */
  agentProfileId: z.string().uuid().optional(),
  /** Lets the workstream's agents use a browser: Bento's panel or the person's own. */
  browser: z.enum(["bento", "own"]).optional(),
});

/** What follows `/agent-<name>` in a first message, the thread's brief. */
export function briefAfterCommand(prompt: string): string {
  return prompt.replace(/^\/agent-\S*\s*/, "").trim();
}

/**
 * The project chat for the consoles: its settings, its threads, and the
 * first message. Later messages go to the chat's card through the card
 * message route.
 */
export function projectChatRoutes(ctx: AppContext) {
  const view = async (tx: ReturnType<typeof db>, projectId: string) => {
    const coordinator = await coordinatorOf(tx, projectId);
    const sessions = await tx
      .select({ session: projectSessions, title: features.title })
      .from(projectSessions)
      .innerJoin(features, eq(features.id, projectSessions.featureId))
      .where(eq(projectSessions.projectId, projectId));
    const ids = [coordinator?.coordinatorProfileId, coordinator?.threadProfileId, ...sessions.map((s) => s.session.coordinatorProfileId)].filter(
      (id): id is string => !!id,
    );
    const profiles = ids.length
      ? await tx
          .select({ id: agentProfiles.id, name: agentProfiles.name, cli: agentProfiles.cli, model: agentProfiles.model })
          .from(agentProfiles)
          .where(inArray(agentProfiles.id, ids))
      : [];
    const agent = (id: string | null | undefined) => profiles.find((p) => p.id === id) ?? null;
    const runs = sessions.length
      ? await tx
          .selectDistinctOn([agentRuns.featureId], {
            featureId: agentRuns.featureId,
            id: agentRuns.id,
            status: agentRuns.status,
            liveSession: agentRuns.liveSession,
            at: sql<string>`coalesce(${agentRuns.endedAt}, ${agentRuns.startedAt}, ${agentRuns.queuedAt})`,
          })
          .from(agentRuns)
          .where(inArray(agentRuns.featureId, sessions.map((s) => s.session.featureId)))
          .orderBy(agentRuns.featureId, desc(agentRuns.queuedAt))
      : [];
    const chats = sessions
      .map(({ session, title }) => {
        const last = runs.find((r) => r.featureId === session.featureId);
        return {
          id: session.id,
          featureId: session.featureId,
          title,
          agent: agent(session.coordinatorProfileId),
          /** Reports are held until the person writes again. */
          waitingForPerson: session.unattendedTurns >= MAX_UNATTENDED_TURNS,
          run: last ? { id: last.id, status: last.status, liveSession: last.liveSession } : null,
          lastActivityAt: new Date(last?.at ?? session.createdAt).toISOString(),
        };
      })
      .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
    const context = await projectContext(tx, projectId);
    return {
      goal: context.goal,
      links: context.links,
      files: context.files.map((f) => ({ id: f.id, name: f.name, mime: f.mime, sizeBytes: f.sizeBytes })),
      /** Null when this server takes a file of any size. */
      fileMaxBytes: projectFileMaxBytes(ctx.env),
      sessions: chats,
      coordinatorAgent: agent(coordinator?.coordinatorProfileId),
      threadAgent: agent(coordinator?.threadProfileId),
      memory: coordinator?.memory ?? null,
      usage: await projectUsage(tx, projectId),
      instructions: coordinator?.instructions ?? null,
      maxThreads: coordinator?.maxThreads ?? DEFAULT_MAX_THREADS,
      threads: await listThreads(tx, projectId),
    };
  };

  return new Hono()
    /**
     * `/agent-<name>` in a chat: the message becomes a new thread on that
     * agent, and the coordinator hears of it like any other thread.
     */
    .post("/:id/chat/threads", bodyLimit({ maxSize: 12 * 1024 * 1024 }), zValidator("json", personThread), async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      if (body.attachments?.length && !ctx.artifacts) return c.json({ error: "This server has no file storage, so it cannot take files with a first message." }, 409);
      const tx = db(c, ctx);
      const [session] = await tx
        .select()
        .from(projectSessions)
        .where(and(eq(projectSessions.id, body.session), eq(projectSessions.projectId, projectId)))
        .limit(1);
      if (!session) return c.json({ error: "not found" }, 404);
      const profile = await ownedProfile(tx, actor(c), body.agentProfileId);
      if (!profile) return c.json({ error: UNKNOWN_AGENT, code: "UNKNOWN_AGENT" }, 400);
      const coordinator = await ensureCoordinator(tx, projectId);
      const person = actor(c);
      // After commit: startThread writes on its own connection.
      respondAfterCommit(c, async () => {
        const started = await startThread(ctx, {
          coordinator,
          session,
          person,
          profileId: profile.id,
          attachments: body.attachments,
          title: sessionTitle(body.prompt).slice(0, THREAD_TITLE_MAX),
          brief: body.prompt,
        });
        if (!started.ok) return c.json({ error: started.reason.charAt(0).toUpperCase() + started.reason.slice(1) }, 409);
        return c.json({ featureId: started.feature.id, run: started.run }, 201);
      });
      return c.json({ error: "The thread could not be started; try once more." }, 500);
    })
    .get("/:id/chat", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      return c.json(await view(db(c, ctx), projectId));
    })
    .patch("/:id/chat", zValidator("json", settings), async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const tx = db(c, ctx);
      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      if (!project) return c.json({ error: "not found" }, 404);
      for (const choice of [body.coordinator, body.thread]) {
        if (!choice) continue;
        const pairing = checkAgentPairing(choice.cli, choice.model);
        if (pairing.status === "impossible") return c.json({ error: pairing.detail }, 400);
      }
      const coordinator = await ensureCoordinator(tx, projectId);
      const profile = (choice: z.infer<typeof agentChoice>) =>
        bareProfileFor(tx, { organizationId: project.organizationId, ownerId: actor(c), cli: choice.cli, model: choice.model });
      const base = body.memoryBase === undefined ? undefined : body.memoryBase?.trim() || null;
      const coordinatorProfileId = body.coordinator ? await profile(body.coordinator) : undefined;
      if (body.session && coordinatorProfileId) {
        const [session] = await tx
          .select()
          .from(projectSessions)
          .where(and(eq(projectSessions.id, body.session), eq(projectSessions.projectId, projectId)))
          .limit(1);
        if (!session) return c.json({ error: "not found" }, 404);
        if (coordinatorProfileId !== session.coordinatorProfileId) {
          await tx.update(projectSessions).set({ coordinatorProfileId, updatedAt: new Date() }).where(eq(projectSessions.id, session.id));
          // A held session would take the next message on the agent it was started with.
          deferAfterCommit(c, async () => {
            await releaseHeldRuns(ctx, session.featureId, { waitMs: 0 }).catch(() => {});
          });
        }
      }
      const updated = await tx
        .update(projectCoordinators)
        .set({
          ...(coordinatorProfileId ? { coordinatorProfileId } : {}),
          ...(body.thread !== undefined ? { threadProfileId: body.thread ? await profile(body.thread) : null } : {}),
          ...(body.instructions !== undefined ? { instructions: body.instructions?.trim() || null } : {}),
          ...(body.maxThreads !== undefined ? { maxThreads: body.maxThreads } : {}),
          ...(body.goal !== undefined ? { goal: body.goal?.trim() || null } : {}),
          ...(body.memory !== undefined ? { memory: body.memory?.trim() || null, memoryEditedAt: new Date() } : {}),
          ...(body.links !== undefined ? { links: body.links.map((l) => ({ title: l.title || l.url, url: l.url })) } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(projectCoordinators.id, coordinator.id),
            body.memory !== undefined && base !== undefined
              ? sql`nullif(trim(coalesce(${projectCoordinators.memory}, '')), '') is not distinct from ${base}`
              : undefined,
          ),
        )
        .returning({ id: projectCoordinators.id });
      if (updated.length === 0) {
        return c.json({ error: "The coordinator changed the memory while you were editing it. Nothing was saved: reopen the settings and edit the memory again." }, 409);
      }
      return c.json(await view(tx, projectId));
    })
    /**
     * Every pull request the project's cards opened. The provisional answer
     * is what Bento last recorded; once the request's transaction has let its
     * connection go, GitHub is asked about the open ones and the answer is
     * replaced if anything changed.
     */
    .get("/:id/chat/pull-requests", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const by = actor(c);
      respondAfterCommit(c, async () =>
        (await refreshProjectPullRequests(ctx, projectId, by).catch(() => false))
          ? Response.json(await listProjectPullRequests(ctx.db, projectId))
          : null,
      );
      return c.json(await listProjectPullRequests(db(c, ctx), projectId));
    })
    /**
     * A reference file for the project's agents. A file of the same name is
     * replaced. The body is the file's bytes, with its name in `?name=` and
     * its type as the content type, streamed into the store. The JSON form
     * older clients send is still taken.
     */
    .post("/:id/chat/files", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const maxBytes = projectFileMaxBytes(ctx.env);
      const legacy = (c.req.header("content-type") ?? "").toLowerCase().startsWith("application/json");
      let name: string;
      let mime: string;
      let legacyData: Buffer | null = null;
      if (legacy) {
        const declared = Number(c.req.header("content-length"));
        if (declared > Math.ceil(LEGACY_UPLOAD_MAX_BYTES / 3) * 4 + 4096) return c.json({ error: tooLargeMessage(LEGACY_UPLOAD_MAX_BYTES) }, 413);
        const parsed = legacyUpload.safeParse(await c.req.json().catch(() => null));
        if (!parsed.success) return c.json({ error: parsed.error.issues[0]?.message ?? "invalid upload" }, 400);
        name = parsed.data.name;
        mime = parsed.data.mime;
        legacyData = Buffer.from(parsed.data.data, "base64");
      } else {
        const parsedName = uploadName.safeParse(c.req.query("name"));
        if (!parsedName.success) return c.json({ error: "Name the file with ?name=." }, 400);
        name = parsedName.data;
        mime = uploadMime.parse(c.req.header("content-type")?.split(";")[0]);
        const declared = Number(c.req.header("content-length"));
        if (maxBytes !== null && declared > maxBytes) return c.json({ error: tooLargeMessage(maxBytes) }, 413);
      }
      const tx = db(c, ctx);
      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      if (!project) return c.json({ error: "not found" }, 404);
      if (!ctx.artifacts) return c.json({ error: "This server has no file storage configured." }, 409);
      const artifacts = ctx.artifacts;
      name = projectFileName(name);
      const existing = await tx.select().from(projectFiles).where(eq(projectFiles.projectId, projectId));
      const replaced = existing.find((f) => f.name === name);
      if (!replaced && existing.length >= PROJECT_FILES_MAX) {
        return c.json({ error: `A project holds at most ${PROJECT_FILES_MAX} files. Remove one first.` }, 409);
      }
      const id = crypto.randomUUID();
      const storageKey = projectFileKey(project.organizationId, projectId, id);
      let sizeBytes: number;
      if (legacyData) {
        const data = legacyData;
        if (maxBytes !== null && data.byteLength > maxBytes) return c.json({ error: tooLargeMessage(maxBytes) }, 413);
        await artifacts.put(storageKey, data, mime);
        sizeBytes = data.byteLength;
      } else {
        const body = c.req.raw.body ? Readable.fromWeb(c.req.raw.body as WebReadableStream) : Readable.from([]);
        try {
          sizeBytes = await artifacts.putStream(storageKey, body, mime, maxBytes);
        } catch (err) {
          if (err instanceof ArtifactTooLarge) return c.json({ error: tooLargeMessage(err.maxBytes) }, 413);
          throw err;
        }
        if (sizeBytes === 0) {
          await artifacts.remove([storageKey]).catch(() => {});
          return c.json({ error: "The file is empty." }, 400);
        }
      }
      deferOnRollback(c, () => artifacts.remove([storageKey]));
      try {
        if (replaced) await tx.delete(projectFiles).where(eq(projectFiles.id, replaced.id));
        await tx.insert(projectFiles).values({ id, projectId, name, mime, sizeBytes, storageKey });
      } catch (err) {
        if (ctx.env.BENTO_MODE !== "multi") await artifacts.remove([storageKey]).catch(() => {});
        throw err;
      }
      if (replaced) deferAfterCommit(c, () => artifacts.remove([replaced.storageKey]).catch(() => {}));
      return c.json(await view(tx, projectId), 201);
    })
    .delete("/:id/chat/files/:fileId", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const tx = db(c, ctx);
      const [removed] = await tx
        .delete(projectFiles)
        .where(and(eq(projectFiles.projectId, projectId), eq(projectFiles.id, c.req.param("fileId"))))
        .returning({ storageKey: projectFiles.storageKey });
      if (!removed) return c.json({ error: "not found" }, 404);
      const artifacts = ctx.artifacts;
      if (artifacts) deferAfterCommit(c, () => artifacts.remove([removed.storageKey]).catch(() => {}));
      return c.json(await view(tx, projectId));
    })
    /**
     * A new chat's first message: makes its coordinator card and starts its
     * agent. Later messages go to that card.
     */
    .post("/:id/chat/start", bodyLimit({ maxSize: 12 * 1024 * 1024 }), zValidator("json", start), async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      if (body.attachments?.length && !ctx.artifacts) return c.json({ error: "This server has no file storage, so it cannot take files with a first message." }, 409);
      const tx = db(c, ctx);
      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      if (!project) return c.json({ error: "not found" }, 404);
      if (!(await projectHasRepositories(tx, projectId))) return c.json({ error: NO_REPOSITORIES }, 409);
      const named = body.agentProfileId ? await ownedProfile(tx, actor(c), body.agentProfileId) : null;
      if (body.agentProfileId && named?.organizationId !== project.organizationId) {
        return c.json({ error: UNKNOWN_AGENT, code: "UNKNOWN_AGENT" }, 400);
      }
      const brief = named ? briefAfterCommand(body.prompt) : null;
      if (named && !brief && !body.attachments?.length) {
        return c.json({ error: `What should ${named.name} work on? Write it after the command.`, code: "NO_BRIEF" }, 400);
      }

      const coordinator = await ensureCoordinator(tx, projectId);
      let profileId = coordinator.coordinatorProfileId;
      if (body.cli && body.model) {
        const pairing = checkAgentPairing(body.cli, body.model);
        if (pairing.status === "impossible") return c.json({ error: pairing.detail }, 400);
        profileId = await bareProfileFor(tx, { organizationId: project.organizationId, ownerId: actor(c), cli: body.cli, model: body.model });
      }
      if (!profileId) {
        return c.json({ error: "Choose the coordinator's agent before the first message.", code: "NO_COORDINATOR_AGENT" }, 400);
      }
      const [profile] = await tx.select().from(agentProfiles).where(eq(agentProfiles.id, profileId)).limit(1);
      if (!profile) return c.json({ error: "Choose the coordinator's agent before the first message.", code: "NO_COORDINATOR_AGENT" }, 400);
      const executor = project.executor ?? "server";
      if (executor === "server") {
        const missing = await missingAgentTool(ctx, await driverForProject(ctx, project, actor(c)), profile.cli);
        if (missing) return c.json({ error: missingToolMessage("local-process", missing, profile.cli), code: "TOOL_NOT_INSTALLED" }, 409);
      }
      const [pipeline] = await tx.select().from(pipelines).where(eq(pipelines.projectId, projectId)).limit(1);
      const [firstStage] = pipeline
        ? await tx.select({ id: stages.id }).from(stages).where(eq(stages.pipelineId, pipeline.id)).orderBy(stages.position).limit(1)
        : [];
      if (!pipeline || !firstStage) return c.json({ error: "Add a stage to this project's pipeline before starting a workstream." }, 400);

      const featureId = crypto.randomUUID();
      const [feature] = await tx
        .insert(features)
        .values({
          id: featureId,
          projectId,
          pipelineId: pipeline.id,
          title: chatTitle(brief || body.prompt),
          description: "",
          standalone: true,
          kind: "coordinator",
          browser: body.browser ?? null,
          // Never published: the coordinator only reads.
          branchName: `bento/coordinator-${featureId.slice(0, 8)}`,
        })
        .returning();
      if (!feature) return c.json({ error: "something went wrong starting the workstream; try again" }, 500);
      const [session] = await tx.insert(projectSessions).values({ projectId, featureId: feature.id, coordinatorProfileId: profileId }).returning();
      if (!session) return c.json({ error: "something went wrong starting the workstream; try again" }, 500);
      await tx.update(projectCoordinators).set({ coordinatorProfileId: profileId, updatedAt: new Date() }).where(eq(projectCoordinators.id, coordinator.id));

      const coordinatorRun = (into: typeof tx, defer: (task: () => void) => void) =>
        startRunIfIdle(into, {
          type: "pipeline" as const,
          featureId: feature.id,
          stageId: firstStage.id,
          agentProfileId: profileId,
          prompt: body.prompt,
          cliSessionId: null,
          executor,
          startedBy: actor(c),
        }, ctx.entitlements, ctx.analytics, defer, ctx.env.BENTO_MODE);

      if (named) {
        /*
         * The thread first, after commit (startThread writes on its own
         * connection), so the coordinator is only told of a thread that exists.
         * A refused thread takes the new chat with it and the composer keeps the text.
         */
        const person = actor(c);
        respondAfterCommit(c, async () => {
          const thread = await startThread(ctx, {
            coordinator,
            session,
            person,
            profileId: named.id,
            attachments: body.attachments,
            title: sessionTitle(brief || named.name).slice(0, THREAD_TITLE_MAX),
            brief: brief || "Read the attached files and do what they ask.",
          });
          const drop = () => ctx.db.delete(features).where(eq(features.id, feature.id));
          if (!thread.ok) {
            await drop();
            return c.json({ error: thread.reason.charAt(0).toUpperCase() + thread.reason.slice(1) }, 409);
          }
          const later: (() => void)[] = [];
          const run = await ctx.db.transaction((t) => coordinatorRun(t as typeof tx, (task) => later.push(task)));
          if (run === "busy" || run === "gone" || "outOfCompute" in run) {
            // The thread stands on its own; only the chat that would have watched it is gone.
            await drop();
            if (run !== "busy" && run !== "gone") return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
            return c.json({ error: "something went wrong starting the workstream; try again" }, 500);
          }
          for (const task of later) task();
          if (executor === "server") await enqueueRun(ctx, run.id);
          return c.json({ featureId: feature.id, sessionId: session.id, run, thread: { featureId: thread.feature.id } }, 201);
        });
        return c.json({ error: "something went wrong starting the workstream; try again" }, 500);
      }

      const run = await coordinatorRun(tx, (task) => deferAfterCommit(c, async () => task()));
      if (run === "busy" || run === "gone" || "outOfCompute" in run) {
        await tx.delete(features).where(eq(features.id, feature.id));
        if (run !== "busy" && run !== "gone") return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
        return c.json({ error: "something went wrong starting the workstream; try again" }, 500);
      }
      if (body.attachments?.length) {
        const inputFiles = await stashRunInputs(ctx, run.id, body.attachments);
        await tx.update(agentRuns).set({ inputFiles }).where(eq(agentRuns.id, run.id));
      }
      if (executor === "server") await enqueueRun(ctx, run.id);
      return c.json({ featureId: feature.id, sessionId: session.id, run }, 201);
    });
}

const CHAT_TITLE_MAX = 60;

/** A chat is named for its first message. */
export function chatTitle(prompt: string): string {
  const line = prompt.split("\n").map((l) => l.trim()).find((l) => l !== "") ?? "New workstream";
  return line.length > CHAT_TITLE_MAX ? `${line.slice(0, CHAT_TITLE_MAX - 3).trimEnd()}...` : line;
}
