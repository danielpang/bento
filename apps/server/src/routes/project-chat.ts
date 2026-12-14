import { zValidator } from "@hono/zod-validator";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agentCli, checkAgentPairing } from "@bento/core";
import { agentProfiles, agentRuns, features, pipelines, projectCoordinators, projects, stages } from "@bento/db";
import { canAccessProject } from "../access.js";
import type { AppContext } from "../context.js";
import { getBetaTester } from "../feature-flags.js";
import { actor } from "../middleware/actor.js";
import { deferAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import {
  MAX_THREADS_LIMIT,
  MAX_UNATTENDED_TURNS,
  bareProfileFor,
  coordinatorOf,
  ensureCoordinator,
  listThreads,
} from "../orchestrator/project-chat.js";
import { enqueueRun } from "../orchestrator/queue.js";
import { driverForProject } from "../orchestrator/sandbox-driver.js";
import { NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "../orchestrator/start-run.js";
import { missingAgentTool, missingToolMessage } from "../tool-availability.js";

const agentChoice = z.object({ cli: agentCli, model: z.string().trim().min(1).max(200) });

const settings = z.object({
  coordinator: agentChoice.optional(),
  /** Null: threads run on the coordinator's agent. */
  thread: agentChoice.nullable().optional(),
  instructions: z.string().max(8000).nullable().optional(),
  maxThreads: z.number().int().min(1).max(MAX_THREADS_LIMIT).optional(),
});

const start = z.object({
  prompt: z.string().trim().min(1).max(20000),
  cli: agentCli.optional(),
  model: z.string().trim().min(1).max(200).optional(),
});

/**
 * The project chat for the consoles: its settings, its threads, and the
 * first message. Later messages go to the chat's card through the card
 * message route. Beta, so a caller without it gets the 404 of a route that
 * is not there.
 */
export function projectChatRoutes(ctx: AppContext) {
  const view = async (tx: ReturnType<typeof db>, projectId: string) => {
    const coordinator = await coordinatorOf(tx, projectId);
    const ids = [coordinator?.coordinatorProfileId, coordinator?.threadProfileId].filter((id): id is string => !!id);
    const profiles = ids.length
      ? await tx
          .select({ id: agentProfiles.id, name: agentProfiles.name, cli: agentProfiles.cli, model: agentProfiles.model })
          .from(agentProfiles)
          .where(inArray(agentProfiles.id, ids))
      : [];
    const agent = (id: string | null | undefined) => profiles.find((p) => p.id === id) ?? null;
    const [run] = coordinator?.featureId
      ? await tx
          .select({ id: agentRuns.id, status: agentRuns.status, liveSession: agentRuns.liveSession })
          .from(agentRuns)
          .where(eq(agentRuns.featureId, coordinator.featureId))
          .orderBy(desc(agentRuns.queuedAt))
          .limit(1)
      : [];
    return {
      featureId: coordinator?.featureId ?? null,
      coordinatorAgent: agent(coordinator?.coordinatorProfileId),
      threadAgent: agent(coordinator?.threadProfileId),
      instructions: coordinator?.instructions ?? null,
      maxThreads: coordinator?.maxThreads ?? 3,
      /** Reports are held until the person writes again. */
      waitingForPerson: (coordinator?.unattendedTurns ?? 0) >= MAX_UNATTENDED_TURNS,
      run: run ?? null,
      threads: await listThreads(tx, projectId),
    };
  };

  return new Hono()
    .get("/:id/chat", async (c) => {
      const projectId = c.req.param("id");
      if (!(await getBetaTester(ctx, c)) || !(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      return c.json(await view(db(c, ctx), projectId));
    })
    .patch("/:id/chat", zValidator("json", settings), async (c) => {
      const projectId = c.req.param("id");
      if (!(await getBetaTester(ctx, c)) || !(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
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
      await tx
        .update(projectCoordinators)
        .set({
          ...(body.coordinator ? { coordinatorProfileId: await profile(body.coordinator) } : {}),
          ...(body.thread !== undefined ? { threadProfileId: body.thread ? await profile(body.thread) : null } : {}),
          ...(body.instructions !== undefined ? { instructions: body.instructions?.trim() || null } : {}),
          ...(body.maxThreads !== undefined ? { maxThreads: body.maxThreads } : {}),
          updatedAt: new Date(),
        })
        .where(eq(projectCoordinators.id, coordinator.id));
      return c.json(await view(tx, projectId));
    })
    /**
     * The chat's first message: makes the coordinator's card and starts its
     * agent. 409 with the card's id once the chat exists, since a message
     * then goes to the card.
     */
    .post("/:id/chat/start", zValidator("json", start), async (c) => {
      const projectId = c.req.param("id");
      if (!(await getBetaTester(ctx, c)) || !(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const tx = db(c, ctx);
      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      if (!project) return c.json({ error: "not found" }, 404);
      if (!(await projectHasRepositories(tx, projectId))) return c.json({ error: NO_REPOSITORIES }, 409);

      let coordinator = await ensureCoordinator(tx, projectId);
      if (coordinator.featureId) {
        return c.json({ error: "This project's chat has already started.", code: "CHAT_STARTED", featureId: coordinator.featureId }, 409);
      }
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
      if (!pipeline || !firstStage) return c.json({ error: "Add a stage to this project's pipeline before starting its chat." }, 400);

      const featureId = crypto.randomUUID();
      const [feature] = await tx
        .insert(features)
        .values({
          id: featureId,
          projectId,
          pipelineId: pipeline.id,
          title: `${project.name} chat`,
          description: "",
          standalone: true,
          kind: "coordinator",
          // Never published: the coordinator only reads.
          branchName: `bento/coordinator-${featureId.slice(0, 8)}`,
        })
        .returning();
      if (!feature) return c.json({ error: "something went wrong starting the chat; try again" }, 500);
      // The compare keeps two first messages from making two chats.
      const claimed = await tx
        .update(projectCoordinators)
        .set({ featureId: feature.id, coordinatorProfileId: profileId, unattendedTurns: 0, updatedAt: new Date() })
        .where(and(eq(projectCoordinators.id, coordinator.id), isNull(projectCoordinators.featureId)))
        .returning();
      if (!claimed[0]) {
        await tx.delete(features).where(eq(features.id, feature.id));
        coordinator = await ensureCoordinator(tx, projectId);
        return c.json({ error: "This project's chat has already started.", code: "CHAT_STARTED", featureId: coordinator.featureId }, 409);
      }
      coordinator = claimed[0];

      const run = await startRunIfIdle(tx, {
        type: "pipeline" as const,
        featureId: feature.id,
        stageId: firstStage.id,
        agentProfileId: profileId,
        prompt: body.prompt,
        cliSessionId: null,
        executor,
        startedBy: actor(c),
      }, ctx.entitlements, ctx.analytics, (task) => deferAfterCommit(c, async () => task()), ctx.env.BENTO_MODE);
      if (run === "busy" || run === "gone" || "outOfCompute" in run) {
        await tx.update(projectCoordinators).set({ featureId: null }).where(eq(projectCoordinators.id, coordinator.id));
        await tx.delete(features).where(eq(features.id, feature.id));
        if (run !== "busy" && run !== "gone") return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
        return c.json({ error: "something went wrong starting the chat; try again" }, 500);
      }
      if (executor === "server") await enqueueRun(ctx, run.id);
      return c.json({ featureId: feature.id, run }, 201);
    });
}
