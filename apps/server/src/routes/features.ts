import { recordedRunEvent } from "../events.js";
import { zValidator } from "@hono/zod-validator";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { NOT_COORDINATOR, coordinatorFollowUp, isCoordinatorCard, personWroteToCoordinator, tellCoordinator } from "../orchestrator/project-chat.js";
import { Hono } from "hono";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { attachToMessage, messageAttachments } from "../message-attachments.js";
import { z } from "zod";
import { continuedRunIds, parentDeleteRefusal, withoutBootSteps, type AgentEvent } from "@bento/core";
import {
  agentProfiles,
  agentRuns,
  featureEvents,
  featureMessages,
  featurePullRequests,
  runArtifacts,
  runEvents,
  features,
  gateChecks,
  member,
  pipelines,
  projects,
  repositories,
  sandboxes,
  user,
} from "@bento/db";
import type { SandboxHandle } from "@bento/sandbox";
import type { AppContext } from "../context.js";
import { deferAfterCommit, respondAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { actor } from "../middleware/actor.js";
import { canAccessProject, getAccessibleFeature } from "../access.js";
import { driverForSandbox, SandboxDriverUnavailable } from "../orchestrator/sandbox-driver.js";
import { childCount, parentRefusal, relatedGroup } from "../feature-tree.js";
import { getBetaTester, runsForCaller } from "../feature-flags.js";
import {
  advanceFeature,
  evaluateFeatureGate,
  finishFeature,
  moveFeatureBack,
  moveFeatureTo,
  recordManualApproval,
  recordRejection,
  reopenFeature,
  activationRefusal,
} from "../orchestrator/gate-evaluator.js";
import { ACTIVE_RUN_STATUSES, CARD_BUSY_ARCHIVE, CARD_BUSY_DELETE, NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "../orchestrator/start-run.js";
import { enqueueRun } from "../orchestrator/queue.js";
import { liveDeliveryOf, nudgeAndAwaitSent } from "../orchestrator/remote-live.js";
import { queueLinearIssueCreate } from "../orchestrator/linear-sync.js";
import {
  claimQueuedMessages,
  enqueueMessage,
  markMessagesDelivered,
  requeueMessages,
} from "../orchestrator/messages.js";
import { latestConversationRun, resolveFollowUpRun } from "../orchestrator/stage-agent.js";
import { releaseHeldRuns } from "../orchestrator/held-run.js";
import { AGENT_SWITCH_WHILE_WORKING, UNKNOWN_AGENT, ownedProfile, switchedFollowUp } from "../orchestrator/agent-switch.js";
import { isSessionCard } from "../orchestrator/session-card.js";
import { asPipelineRun } from "../orchestrator/pipeline-run.js";
import { buildCiFixPrompt, buildConflictResolutionPrompt, buildRebaseForPublishPrompt } from "../orchestrator/prompt.js";
import { finishMergedSession, recordEnded } from "../orchestrator/project-pulls.js";
import { GITHUB_NOT_CONNECTED, publishCard } from "../orchestrator/publish-card.js";
import { startFeatureFollowUpRun, startFeatureRebaseRun } from "../orchestrator/rebase-run.js";
import { parseRepoUrl, type GitHubClient, type GitHubPublisher } from "@bento/github";
import { githubConnectionFor } from "../github.js";
import {
  featurePullRequestHistory,
  featurePullRequestTargets,
  pullRequestStateOf,
  type FeaturePullRequestTarget,
} from "../feature-prs.js";
import { collectFeatureChanges } from "../feature-changes.js";

const createFeature = z.object({
  projectId: z.string().uuid(),
  title: z.string().min(1),
  description: z.string().default(""),
  /** The card this one was split out of. */
  parentId: z.string().uuid().optional(),
});

/** The card's log with who moved it, joined here so every reader agrees. */
function featureHistory(c: Parameters<typeof db>[0], ctx: AppContext, featureId: string) {
  return db(c, ctx)
    .select({
      event: featureEvents,
      actorName: user.name,
      actorEmail: user.email,
    })
    .from(featureEvents)
    .leftJoin(user, eq(user.id, featureEvents.actorUserId))
    .where(eq(featureEvents.featureId, featureId))
    .orderBy(asc(featureEvents.at));
}

/** Attaches to each card the URL of the row `features.pr_number` mirrors. */
async function withPullRequestUrls<T extends { id: string; prNumber: number | null }>(
  c: Parameters<typeof db>[0],
  ctx: AppContext,
  rows: T[],
): Promise<(T & { prUrl: string | null })[]> {
  const wanted = rows.filter((row) => row.prNumber !== null).map((row) => row.id);
  if (wanted.length === 0) return rows.map((row) => ({ ...row, prUrl: null }));
  const prs = await db(c, ctx)
    .select()
    .from(featurePullRequests)
    .where(inArray(featurePullRequests.featureId, wanted))
    .orderBy(asc(featurePullRequests.createdAt));
  /**
   * Matched on the number the card mirrors: a card keeps a row per branch it
   * published from. First match wins (numbers are per repository), and the
   * oldest row is the fallback for a number linked by hand.
   */
  const byNumber = new Map<string, string>();
  const oldest = new Map<string, string>();
  for (const pr of prs) {
    const owner = rows.find((row) => row.id === pr.featureId);
    if (!owner) continue;
    if (!oldest.has(pr.featureId)) oldest.set(pr.featureId, pr.url);
    if (owner.prNumber === pr.number && !byNumber.has(pr.featureId)) byNumber.set(pr.featureId, pr.url);
  }
  return rows.map((row) => ({ ...row, prUrl: byNumber.get(row.id) ?? oldest.get(row.id) ?? null }));
}

/** "acme/api" from a GitHub address, for a repository no longer in the project. */
function repoNameFromUrl(repoUrl: string): string {
  return repoUrl.replace(/\.git$/, "").split("/").slice(-2).join("/") || repoUrl;
}

interface PullRequestMergeRow {
  name: string;
  number: number;
  url: string;
  defaultBranch: string;
  /**
   * "conflicted" implies the pull request is still open. "unknown" is
   * anything unreadable: no GitHub connection, a non-GitHub remote,
   * mergeability still computing, a refused read.
   */
  state: "clean" | "conflicted" | "unknown";
}

interface PullRequestCheckRow {
  name: string;
  number: number;
  url: string;
  /** "passed" also when no checks are configured. "unknown" is anything unreadable. */
  state: "passed" | "pending" | "failed" | "unknown";
}

/**
 * In multi mode a slow GitHub answer holds a pooled connection inside the
 * tenant transaction. Past this bound the state is "unknown".
 */
const MERGE_STATE_TIMEOUT_MS = 8000;

/** One failing read does not spoil the others. */
async function readMergeStates(
  connection: (GitHubClient & GitHubPublisher) | undefined,
  rows: FeaturePullRequestTarget[],
): Promise<PullRequestMergeRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const base: Omit<PullRequestMergeRow, "state"> = {
        name: row.name ?? repoNameFromUrl(row.repoUrl),
        number: row.number,
        url: row.url,
        defaultBranch: row.defaultBranch ?? "main",
      };
      const parsed = parseRepoUrl(row.repoUrl);
      if (!connection?.mergeState || !parsed) return { ...base, state: "unknown" };
      try {
        const summary = await boundedRead(
          connection.mergeState({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
        );
        return { ...base, state: summary.state };
      } catch {
        return { ...base, state: "unknown" };
      }
    }),
  );
}

interface PullRequestStateRow {
  number: number;
  url: string;
  /** "closed" means closed without merging. "unknown" is anything unreadable. */
  state: "merged" | "open" | "closed" | "unknown";
}

/** One failing read does not spoil the others. */
async function readPullRequestStates(
  connection: (GitHubClient & GitHubPublisher) | undefined,
  rows: (FeaturePullRequestTarget & { state?: string })[],
): Promise<PullRequestStateRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const base = { number: row.number, url: row.url };
      if (row.state === "merged") return { ...base, state: "merged" as const };
      const parsed = parseRepoUrl(row.repoUrl);
      if (!connection || !parsed) return { ...base, state: "unknown" as const };
      try {
        const pr = await boundedRead(
          connection.getPullRequest({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
        );
        return { ...base, state: pullRequestStateOf(pr) };
      } catch {
        return { ...base, state: "unknown" as const };
      }
    }),
  );
}

/** One failing read does not spoil the others. */
async function readCheckStates(
  connection: (GitHubClient & GitHubPublisher) | undefined,
  rows: FeaturePullRequestTarget[],
): Promise<PullRequestCheckRow[]> {
  return Promise.all(
    rows.map(async (row) => {
      const base: Omit<PullRequestCheckRow, "state"> = {
        name: row.name ?? repoNameFromUrl(row.repoUrl),
        number: row.number,
        url: row.url,
      };
      const parsed = parseRepoUrl(row.repoUrl);
      if (!connection || !parsed) return { ...base, state: "unknown" };
      try {
        const checks = await boundedRead(
          connection.checks({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
        );
        if (checks.failed > 0) return { ...base, state: "failed" };
        if (checks.pending > 0) return { ...base, state: "pending" };
        return { ...base, state: "passed" };
      } catch {
        return { ...base, state: "unknown" };
      }
    }),
  );
}

/** The timer is cleared on the fast path so it cannot outlive the request. */
async function boundedRead<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("merge state read timed out")), MERGE_STATE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Thrown so the delete rolls back: a deleted card with a running machine is a
 * billed sandbox nothing can find.
 */
class SandboxDestroyFailed extends Error {
  /** A missing driver will fail the same way on every retry. */
  readonly permanent: boolean;

  constructor(message: string, permanent = false) {
    super(message);
    this.permanent = permanent;
  }
}

/** Events returned per finished run by the conversation route: the tail. */
export const CONVERSATION_EVENTS_PER_RUN = 200;

export function featureRoutes(ctx: AppContext) {
  return new Hono()
    .get("/", async (c) => {
      const projectId = c.req.query("projectId");
      if (!projectId) return c.json({ error: "projectId is required" }, 400);
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx).select().from(features).where(and(eq(features.projectId, projectId), NOT_COORDINATOR));
      return c.json(await withPullRequestUrls(c, ctx, rows));
    })
    .post("/", zValidator("json", createFeature), async (c) => {
      const body = c.req.valid("json");
      if (!(await canAccessProject(ctx, c, body.projectId))) return c.json({ error: "not found" }, 404);
      const [pipeline] = await db(c, ctx)
        .select()
        .from(pipelines)
        .where(eq(pipelines.projectId, body.projectId));
      if (!pipeline) return c.json({ error: "project has no pipeline" }, 400);
      /**
       * The parent must be visible to the caller, in this project, and not
       * deep in a chain of splits. The access check comes first, with the
       * usual 404.
       */
      if (body.parentId) {
        const parent = await getAccessibleFeature(ctx, c, body.parentId);
        if (!parent) return c.json({ error: "not found" }, 404);
        const refusal = await parentRefusal(db(c, ctx), {
          parentId: body.parentId,
          projectId: body.projectId,
        });
        if (refusal) return c.json({ error: refusal }, 400);
      }
      const [feature] = await db(c, ctx)
        .insert(features)
        .values({
          projectId: body.projectId,
          pipelineId: pipeline.id,
          title: body.title,
          description: body.description,
          ...(body.parentId ? { parentId: body.parentId } : {}),
        })
        .returning();
      if (!feature) return c.json({ error: "something went wrong saving the card; try again" }, 500);
      // Mirror the card into Linear. Queued so a slow Linear never blocks the
      // card, and after the commit (like the metric) so the card exists.
      const createdBy = actor(c);
      deferAfterCommit(c, async () => {
        ctx.analytics?.capture({
          event: "feature card created",
          userId: createdBy,
          organizationId: feature.organizationId,
          properties: { feature_id: feature.id, project_id: feature.projectId },
        });
        await queueLinearIssueCreate(ctx, feature);
      });
      return c.json(feature, 201);
    })
    .get("/:id", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const runs = await db(c, ctx)
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.featureId, feature.id))
        .orderBy(desc(agentRuns.queuedAt));
      const [withUrl] = await withPullRequestUrls(c, ctx, [feature]);
      /** All of them: a card spanning repositories has a pull request in each. */
      const pullRequests = await featurePullRequestTargets(db(c, ctx), feature);
      /** And those on earlier branches. /pull-request-status says which merged. */
      const history = await featurePullRequestHistory(db(c, ctx), feature);
      const continued = continuedRunIds([...runs].reverse());
      return c.json({
        ...(withUrl ?? feature),
        runs: (await runsForCaller(ctx, c, runs)).map((run) => ({ ...run, continues: continued.has(run.id) })),
        pullRequests: pullRequests.map((pr) => ({
          // A removed repository's pull request is named by its address.
          name: pr.name ?? repoNameFromUrl(pr.repoUrl),
          number: pr.number,
          url: pr.url,
        })),
        pullRequestHistory: history.map((pr) => ({
          name: pr.name ?? repoNameFromUrl(pr.repoUrl),
          number: pr.number,
          url: pr.url,
          branch: pr.branch,
          current: pr.current,
        })),
      });
    })
    /**
     * Removes the card with its runs, transcripts, history, gate checks and
     * sandbox. The branch and pull requests survive untracked. A card that
     * spawned others is refused: the foreign key deliberately has no cascade.
     */
    .delete("/:id", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);

      // An agent only waiting to be spoken to is not a reason to refuse.
      await releaseHeldRuns(ctx, feature.id);
      const outcome = await db(c, ctx)
        .transaction(async (tx) => {
          /** The row lock startRunIfIdle takes, so a delete and a run start serialize. */
          const [locked] = await tx
            .select({ id: features.id })
            .from(features)
            .where(eq(features.id, feature.id))
            .for("update");
          if (!locked) return "gone" as const;

          // After the lock, so a part filed this instant is counted, not a
          // 500.
          const children = await childCount(tx, feature.id);
          if (children > 0) return { refused: parentDeleteRefusal(children) };

          const [active] = await tx
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(and(eq(agentRuns.featureId, feature.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
            .limit(1);
          // Queued counts as working, so no job can name a run this delete
          // removes.
          if (active) return "busy" as const;

          /**
           * The machines go before the rows, and a failure fails the request:
           * the other order leaves a metered sandbox nothing can name.
           * Destroyed rows are read too, so they go as well.
           */
          const owned = await tx.select().from(sandboxes).where(eq(sandboxes.featureId, feature.id));
          for (const sandbox of owned.filter((s) => s.status !== "destroyed")) {
            try {
              const driver = driverForSandbox(ctx.drivers, sandbox, ctx);
              const handle: SandboxHandle = {
                externalId: sandbox.externalId,
                provider: driver.provider,
                workdir: sandbox.workdir,
                ...(sandbox.imageRef ? { imageRef: sandbox.imageRef } : {}),
              };
              await driver.destroy(handle);
            } catch (err) {
              if (err instanceof SandboxDriverUnavailable) {
                throw new SandboxDestroyFailed(
                  `No ${err.provider} driver is configured on this server, so the sandbox cannot be destroyed from here. The card was not deleted.`,
                  true,
                );
              }
              throw new SandboxDestroyFailed(err instanceof Error ? err.message : String(err));
            }
          }

          // Local mode: removing the worktree leaves the branch where it is.
          // Uncommitted work goes, and so does the workspace directory.
          const repos = await tx.select().from(repositories).where(eq(repositories.projectId, feature.projectId));
          await ctx.worktrees.removeWorkspace(repos, feature.id);

          // Runs, gate checks, history and pull request links cascade from
          // this row.
          await tx.delete(features).where(eq(features.id, feature.id));
          /**
           * The sandbox rows go last and by id: agent_runs.sandbox_id is "no
           * action", and the delete above set their feature_id to null. That
           * "set null" normally leaves evidence of a machine adrift; here the
           * machines are confirmed gone.
           */
          if (owned.length > 0) {
            await tx.delete(sandboxes).where(
              inArray(
                sandboxes.id,
                owned.map((s) => s.id),
              ),
            );
          }
          return "deleted" as const;
        })
        .catch((err: unknown) => {
          if (err instanceof SandboxDestroyFailed) return err;
          throw err;
        });

      if (outcome instanceof SandboxDestroyFailed) {
        if (outcome.permanent) return c.json({ error: outcome.message }, 409);
        return c.json(
          { error: `the sandbox could not be destroyed (${outcome.message}). The card was not deleted; try again` },
          502,
        );
      }
      // A repeat is 404: success would not tell "already deleted" from "not
      // yours".
      if (outcome === "gone") return c.json({ error: "not found" }, 404);
      if (outcome === "busy") return c.json({ error: CARD_BUSY_DELETE }, 409);
      if (typeof outcome === "object" && "refused" in outcome) {
        return c.json({ error: outcome.refused }, 409);
      }

      ctx.bus.emitBoardEvent({
        type: "feature_deleted",
        projectId: feature.projectId,
        featureId: feature.id,
      });
      return c.json({ ok: true });
    })
    /**
     * Hides a session from Sessions until it is restored. A held agent is let
     * go first; one in the middle of a turn is refused, not stopped.
     */
    .post("/:id/archive", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (isCoordinatorCard(feature)) return c.json({ error: "A workstream cannot be archived." }, 400);
      if (feature.archivedAt) return c.json(feature);

      await releaseHeldRuns(ctx, feature.id);
      const outcome = await db(c, ctx).transaction(async (tx) => {
        const [locked] = await tx.select({ id: features.id }).from(features).where(eq(features.id, feature.id)).for("update");
        if (!locked) return "gone" as const;
        const [active] = await tx
          .select({ id: agentRuns.id })
          .from(agentRuns)
          .where(and(eq(agentRuns.featureId, feature.id), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
          .limit(1);
        if (active) return "busy" as const;
        const [updated] = await tx
          .update(features)
          .set({ archivedAt: new Date() })
          .where(eq(features.id, feature.id))
          .returning();
        return updated ?? ("gone" as const);
      });
      if (outcome === "gone") return c.json({ error: "not found" }, 404);
      if (outcome === "busy") return c.json({ error: CARD_BUSY_ARCHIVE, code: "CARD_BUSY" }, 409);
      ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: feature.projectId, featureId: feature.id });
      return c.json(outcome);
    })
    .post("/:id/unarchive", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (!feature.archivedAt) return c.json(feature);
      const [updated] = await db(c, ctx)
        .update(features)
        .set({ archivedAt: null, updatedAt: new Date() })
        .where(eq(features.id, feature.id))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: feature.projectId, featureId: feature.id });
      return c.json(updated);
    })
    /** Which browser this card's agents may use, or null for none. A held agent is let go, since its tools are fixed. */
    .put("/:id/browser", zValidator("json", z.object({ browser: z.enum(["bento", "own"]).nullable() })), async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const { browser } = c.req.valid("json");
      if (feature.browser === browser) return c.json(feature);
      const [updated] = await db(c, ctx)
        .update(features)
        .set({ browser, updatedAt: new Date() })
        .where(eq(features.id, feature.id))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      deferAfterCommit(c, async () => {
        await releaseHeldRuns(ctx, feature.id, { waitMs: 0 }).catch(() => {});
        ctx.bus.emitBoardEvent({ type: "feature_updated", projectId: feature.projectId, featureId: feature.id });
      });
      return c.json(updated);
    })
    /** Every finished run's events in order. The live run is streamed instead. */
    .get("/:id/conversation", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const terminal = ["succeeded", "failed", "cancelled"];
      const runRows = await db(c, ctx)
        .select()
        .from(agentRuns)
        .where(eq(agentRuns.featureId, feature.id))
        .orderBy(asc(agentRuns.queuedAt));
      // The last 30 finished runs bound the payload.
      const finishedRuns = runRows.filter((r) => terminal.includes(r.status)).slice(-30);
      // By the runs' own profiles, so a colleague's agent is named.
      const profileIds = [...new Set(finishedRuns.map((r) => r.agentProfileId))];
      const profileRows = profileIds.length
        ? await db(c, ctx)
            .select({ id: agentProfiles.id, name: agentProfiles.name })
            .from(agentProfiles)
            .where(inArray(agentProfiles.id, profileIds))
        : [];
      const names = new Map(profileRows.map((p) => [p.id, p.name]));

      /** The tail of each run. GET /api/runs/:id/events/before pages the rest. */
      // Decided over every run, not only the finished ones shown: the
      // run a block continues may be older than the thirty kept here.
      const continued = continuedRunIds(runRows);
      const blocks = [];
      for (const run of finishedRuns) {
        const tail = await db(c, ctx)
          .select({ seq: runEvents.seq, type: runEvents.type, payload: runEvents.payload, ts: runEvents.ts })
          .from(runEvents)
          .where(eq(runEvents.runId, run.id))
          .orderBy(desc(runEvents.seq))
          .limit(CONVERSATION_EVENTS_PER_RUN);
        tail.reverse();
        const firstSeq = tail[0]?.seq ?? null;
        const earlierRows = firstSeq === null || firstSeq <= 1
          ? []
          : await db(c, ctx)
              .select({ earlier: sql<number>`count(*)::int` })
              .from(runEvents)
              .where(and(eq(runEvents.runId, run.id), sql`${runEvents.seq} < ${firstSeq}`));
        const earlier = earlierRows[0]?.earlier ?? 0;
        // Keep the checklist visible without adding out-of-page rows to the transcript.
        const olderTodos = feature.projectSessionId && firstSeq !== null && earlier > 0 && !tail.some((e) => e.type === "thread_todos")
          ? (await db(c, ctx)
              .select({ seq: runEvents.seq, payload: runEvents.payload })
              .from(runEvents)
              .where(and(eq(runEvents.runId, run.id), eq(runEvents.type, "thread_todos"), sql`${runEvents.seq} < ${firstSeq}`))
              .orderBy(desc(runEvents.seq))
              .limit(1))[0]
          : undefined;
        const todoEvent = olderTodos?.payload as AgentEvent | undefined;
        blocks.push({
          runId: run.id,
          agentName: names.get(run.agentProfileId) ?? "agent",
          queuedAt: run.queuedAt,
          status: run.status,
          /** A continuing run's boot steps are left out here, so every client agrees. */
          continues: continued.has(run.id),
          events: continued.has(run.id)
            ? withoutBootSteps(tail.map(recordedRunEvent), true)
            : tail.map(recordedRunEvent),
          firstSeq,
          earlier,
          ...(olderTodos && todoEvent?.type === "thread_todos" ? { olderTodos: { seq: olderTodos.seq, items: todoEvent.items } } : {}),
        });
      }
      // Messages not yet a user line in any transcript, so a reload shows
      // each once. A run a message started writes it as it is claimed, which
      // can wait on a full queue.
      const pending = await db(c, ctx)
        .select()
        .from(featureMessages)
        .where(and(
          eq(featureMessages.featureId, feature.id),
          sql`(${featureMessages.status} = 'queued' or (
            ${featureMessages.status} = 'delivered'
            and exists (select 1 from ${agentRuns} r where r.id = ${featureMessages.runId} and r.status in ('queued', 'starting'))
            and not exists (select 1 from ${runEvents} e where e.run_id = ${featureMessages.runId} and e.type = 'message' and e.payload->>'role' = 'user')
          ))`,
        ))
        .orderBy(asc(featureMessages.createdAt));
      return c.json({
        blocks,
        pending: pending.map((m) => ({ id: m.id, text: m.text, status: m.status, createdAt: m.createdAt })),
      });
    })
    /**
     * A message to the card's agent. Idle: it resumes the latest session now.
     * Working: it waits and is delivered as a resume when the run ends.
     */
    .post("/:id/message", bodyLimit({ maxSize: 12 * 1024 * 1024 }), zValidator("json", z.object({
      text: z.string().max(20000),
      attachments: messageAttachments.optional(),
      /** The agent that answers, from here on: `/agent-<name>` in a composer. */
      agentProfileId: z.string().uuid().optional(),
    })), async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      const owned = body.agentProfileId ? await ownedProfile(db(c, ctx), actor(c), body.agentProfileId) : null;
      // Another team's agent would carry that team's keys into this card's run.
      const switchTo = owned && owned.organizationId === feature.organizationId ? owned : null;
      if (body.agentProfileId && !switchTo) return c.json({ error: UNKNOWN_AGENT, code: "UNKNOWN_AGENT" }, 400);
      // A chat's coordinator keeps its own agent: `/agent-<name>` there starts a thread (POST /api/projects/:id/chat/threads).
      if (switchTo && isCoordinatorCard(feature)) return c.json({ error: "In a project chat, naming an agent starts a thread on it." }, 400);
      // A session finished by its merge is reopened by the next message; any other finished card is reopened by hand.
      const reopens = feature.status === "done" && isSessionCard(feature) && !isCoordinatorCard(feature) && Boolean(body.text.trim() || body.attachments?.length);
      if (feature.status === "cancelled" || (feature.status === "done" && !reopens)) {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      if (reopens) {
        const refused = await activationRefusal(ctx, feature);
        if (refused) return c.json({ error: refused }, 402);
        if (!(await reopenFeature(ctx, feature.id, actor(c)))) return c.json({ error: "the card moved while you were looking at it" }, 409);
      }
      let text = body.text.trim();
      if (!text && !body.attachments?.length) return c.json({ error: "Enter a message or attach a file." }, 400);
      const newestRun = () =>
        db(c, ctx)
          .select()
          .from(agentRuns)
          .where(and(eq(agentRuns.featureId, feature.id), eq(agentRuns.type, "pipeline")))
          .orderBy(desc(agentRuns.queuedAt))
          .limit(1);
      let [newest] = await newestRun();
      /*
       * Another agent cannot speak into this one's process, so a held agent is
       * let go first and the message starts the new one. One mid turn is not
       * cut off.
       */
      if (switchTo && newest && newest.agentProfileId !== switchTo.id && (ACTIVE_RUN_STATUSES as readonly string[]).includes(newest.status)) {
        if ((await releaseHeldRuns(ctx, feature.id)) !== "idle") {
          return c.json({ error: AGENT_SWITCH_WHILE_WORKING, code: "CARD_BUSY" }, 409);
        }
        [newest] = await newestRun();
      }
      if (!newest) {
        return c.json({ error: "no agent has run on this card yet; start one first" }, 400);
      }
      const latest = asPipelineRun(newest);
      const working =
        latest.status === "queued" || latest.status === "starting" || latest.status === "running";
      // An idle card would start a new workspace, which needs a checkout.
      if (!working && !(await projectHasRepositories(db(c, ctx), feature.projectId))) {
        return c.json({ error: NO_REPOSITORIES }, 409);
      }

      if (body.attachments?.length) {
        const [sandbox] = await db(c, ctx).select().from(sandboxes)
          .where(and(eq(sandboxes.featureId, feature.id), ne(sandboxes.status, "destroyed")))
          .orderBy(desc(sandboxes.createdAt)).limit(1);
        const attached = await attachToMessage(ctx, sandbox, body.attachments, text);
        if ("error" in attached) return c.json({ error: attached.error }, attached.status);
        text = attached.text;
      }

      /**
       * Durable first: whatever delivery does, the lifecycle and boot sweep
       * find the row.
       */
      const messageId = await enqueueMessage(db(c, ctx), feature.id, text, actor(c));
      // Reports held past the unattended ceiling go out now that a person is here.
      if (isCoordinatorCard(feature)) {
        const coordinatorId = await personWroteToCoordinator(ctx, db(c, ctx), feature.id);
        if (coordinatorId) deferAfterCommit(c, () => tellCoordinator(ctx, coordinatorId).catch(() => {}));
      }

      if (latest.status === "queued" || latest.status === "starting" || latest.status === "running") {
        // A live session hears it now, steering (pi) or queued behind the
        // turn (Claude Code). With none, it stays parked until the run ends.
        const liveSession = ctx.liveInputs.get(latest.id);
        if (liveSession && (await liveSession.deliver(text))) {
          await db(c, ctx)
            .update(featureMessages)
            .set({ status: "sent", runId: latest.id, sentAt: new Date() })
            .where(eq(featureMessages.id, messageId));
          return c.json({ queued: false as const, live: true as const, delivery: liveSession.delivery });
        }
        /*
         * The run may be live on another server: the row is committed, that
         * server is told to claim it (run-ownership.ts), and the row is
         * watched for about a second. Sent means live; otherwise it stays
         * parked and the answer is queued.
         */
        respondAfterCommit(c, async () => {
          const sent = await nudgeAndAwaitSent(ctx, latest.id, async () => {
            const [row] = await ctx.db
              .select({ status: featureMessages.status })
              .from(featureMessages)
              .where(eq(featureMessages.id, messageId))
              .limit(1);
            return row?.status === "sent";
          });
          if (!sent) return null;
          const delivery = (await liveDeliveryOf(ctx, latest.id)) ?? "queue";
          return c.json({ queued: false as const, live: true as const, delivery });
        });
        return c.json({ queued: true as const });
      }
      /**
       * A follow-up continues the card's own work, never a judge's: the
       * newest non-judge run names the agent, stage and session, unless the
       * card has moved stage, whose pipeline agent then takes over.
       */
      const conversation = await latestConversationRun(db(c, ctx), feature.id);
      const followUp = await resolveFollowUpRun(db(c, ctx), feature, conversation ?? latest);
      const resumeFrom = await coordinatorFollowUp(
        db(c, ctx),
        feature,
        switchTo ? await switchedFollowUp(db(c, ctx), followUp, switchTo) : followUp,
        ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS,
      );
      // Only this person's messages may spend this person's connection.
      // Legacy local messages have no author, but local mode has one user.
      const claimed = await claimQueuedMessages(db(c, ctx), feature.id, {
        userId: actor(c), includeAnonymous: ctx.env.BENTO_MODE !== "multi",
      });
      if (claimed.length === 0) {
        // A terminal path claimed it in the same instant; its run
        // carries the message.
        return c.json({ queued: true as const });
      }
      const run = await startRunIfIdle(db(c, ctx), {
        type: "pipeline" as const,
        featureId: feature.id,
        stageId: resumeFrom.stageId,
        agentProfileId: resumeFrom.agentProfileId,
        prompt: claimed.map((m) => m.text).join("\n"),
        cliSessionId: resumeFrom.cliSessionId,
        executor: resumeFrom.executor,
        // The person sending the message owns the hours the resumed run
        // spends.
        startedBy: actor(c),
      }, ctx.entitlements, ctx.analytics, (task) => deferAfterCommit(c, async () => task()), ctx.env.BENTO_MODE);
      // A run started meanwhile: the messages wait for it like any other.
      if (run === "busy") {
        await requeueMessages(db(c, ctx), claimed.map((m) => m.id));
        return c.json({ queued: true as const });
      }
      if (run === "gone") return c.json({ error: "not found" }, 404);
      if ("outOfCompute" in run) {
        // Out of compute: requeued for the stranded sweep to deliver later.
        await requeueMessages(db(c, ctx), claimed.map((m) => m.id));
        return c.json({ queued: true as const });
      }
      // The run's prompt carries them, so they are delivered: a run that
      // fails is resumed, not redelivered.
      await markMessagesDelivered(db(c, ctx), claimed.map((m) => m.id), run.id);
      if (resumeFrom.executor === "server") await enqueueRun(ctx, run.id);
      return c.json({ queued: false as const, run }, 201);
    })
    /**
     * What the card's agents produced, per repository: changed files, the
     * diff, and docs/bento/ write-ups. Read from the feature branch in each
     * source repository, so it outlives the sandbox and the worktree.
     */
    .get("/:id/changes", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const repos = await collectFeatureChanges(ctx, feature.projectId, feature.branchName);
      return c.json({ branch: feature.branchName, repositories: repos });
    })
    /** Artifact metadata, newest first. Bodies: /api/artifacts/:id/content. */
    .get("/:id/artifacts", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx)
        .select({
          id: runArtifacts.id,
          runId: runArtifacts.runId,
          stageSlug: runArtifacts.stageSlug,
          stageName: runArtifacts.stageName,
          path: runArtifacts.path,
          kind: runArtifacts.kind,
          mime: runArtifacts.mime,
          size: runArtifacts.size,
          createdAt: runArtifacts.createdAt,
        })
        .from(runArtifacts)
        .where(eq(runArtifacts.featureId, feature.id))
        .orderBy(desc(runArtifacts.createdAt))
        .limit(200);
      return c.json(rows);
    })
    /**
     * The card a split started from and every card it produced. A child
     * resolves upward first, so both ends answer alike. Null for a card in no
     * group.
     */
    .get("/:id/related", async (c) => {
      // Unfinished product, so a non-tester gets 404. The access check still
      // runs after it: the flag is not an authorization boundary.
      if (!(await getBetaTester(ctx, c))) return c.json({ error: "not found" }, 404);
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      return c.json(await relatedGroup(db(c, ctx), feature));
    })
    /** Advances unconditionally: the user is the gate. /approve honors criteria. */
    .post("/:id/advance", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      if (!feature.currentStageId) {
        const refused = await activationRefusal(ctx, feature);
        if (refused) return c.json({ error: refused }, 402);
      }
      // The stage guard makes a double click one advance, not two.
      const result = await advanceFeature(ctx, feature.id, "manual", actor(c), feature.currentStageId);
      if (!result) return c.json({ error: "this project has no stages yet; add them under Pipeline first" }, 400);
      const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
      return c.json(updated);
    })
    .post("/:id/back", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (feature.status === "cancelled") return c.json({ error: "feature is cancelled" }, 409);

      /**
       * From done, back means reopen into the stage it finished in. Asked
       * before the backlog refusal, because a card finished from the backlog
       * has no stage.
       */
      if (feature.status === "done") {
        const refused = await activationRefusal(ctx, feature);
        if (refused) return c.json({ error: refused }, 402);
        const result = await reopenFeature(ctx, feature.id, actor(c));
        if (!result) return c.json({ error: "the card moved while you were looking at it" }, 409);
        const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
        return c.json(updated);
      }

      if (!feature.currentStageId) return c.json({ error: "feature is already in the backlog" }, 409);

      const result = await moveFeatureBack(ctx, feature.id, "manual", actor(c));
      if (!result) return c.json({ error: "the card moved while you were looking at it" }, 409);
      const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
      return c.json(updated);
    })
    /** Done from anywhere. Not a /move target: done is a status with no stage id. */
    .post("/:id/finish", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (feature.status === "done") return c.json({ error: "feature is already done" }, 409);
      if (feature.status === "cancelled") return c.json({ error: "feature is cancelled; reopen it first" }, 409);
      // No activation check: a done card is not live, and the plan counts
      // live cards.
      const result = await finishFeature(ctx, feature.id, actor(c));
      if (!result) return c.json({ error: "the card moved while you were looking at it" }, 409);
      const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
      return c.json(updated);
    })
    /**
     * Any stage or the backlog (a drag between lanes). Forward acts like
     * advance, backward like send-back, and neither records an approval.
     */
    .post(
      "/:id/move",
      zValidator("json", z.object({ stageId: z.string().uuid().nullable() })),
      async (c) => {
        const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
        if (!feature) return c.json({ error: "not found" }, 404);
        if (feature.status === "done" || feature.status === "cancelled") {
          return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
        }
        const target = c.req.valid("json").stageId;
        if (!feature.currentStageId && target) {
          const refused = await activationRefusal(ctx, feature);
          if (refused) return c.json({ error: refused }, 402);
        }
        const result = await moveFeatureTo(ctx, feature.id, target, actor(c));
        if (!result) return c.json({ error: "that stage is not part of this card's pipeline" }, 400);
        const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
        return c.json(updated);
      },
    )
    /** Approves a manual stage, advancing the card without consulting criteria. */
    .post("/:id/approve", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (!feature.currentStageId) return c.json({ error: "feature is not in a stage" }, 400);
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }

      // The approval is still recorded, so the history says who decided and
      // when.
      await recordManualApproval(ctx, feature.id, feature.currentStageId);
      const result = await advanceFeature(ctx, feature.id, "manual", actor(c), feature.currentStageId);
      if (!result) return c.json({ error: "this project has no stages yet; add them under Pipeline first" }, 400);

      const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
      const checks = await db(c, ctx).select().from(gateChecks).where(eq(gateChecks.featureId, feature.id));
      return c.json({ feature: updated, gateChecks: checks });
    })
    .post("/:id/reject", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (!feature.currentStageId) return c.json({ error: "feature is not in a stage" }, 400);
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      const reason = c.req.query("reason")?.slice(0, 500);

      await recordRejection(ctx, feature.id, feature.currentStageId, reason);
      const result = await moveFeatureBack(ctx, feature.id, "manual", actor(c));
      if (!result) return c.json({ error: "the card moved while you were looking at it" }, 409);

      const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
      return c.json(updated);
    })
    .get("/:id/gate", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const checks = feature.currentStageId
        ? await db(c, ctx)
            .select()
            .from(gateChecks)
            .where(and(eq(gateChecks.featureId, feature.id), eq(gateChecks.stageId, feature.currentStageId)))
        : [];
      return c.json({ status: feature.status, currentStageId: feature.currentStageId, checks });
    })
    /** Forces a gate re-check (the "re-run checks" button). */
    .post("/:id/recheck", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      // Refused out loud: the evaluator would quietly skip these.
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      if (!feature.currentStageId) {
        return c.json({ error: "feature is not in a stage; there is no gate to check" }, 400);
      }
      await evaluateFeatureGate(ctx, feature.id);
      const [updated] = await db(c, ctx).select().from(features).where(eq(features.id, feature.id));
      return c.json(updated);
    })
    /**
     * Publishes the card's branch and pull requests on demand. The server
     * pushes, never the agent: a push credential must not enter a sandbox. A
     * host driver reads worktrees and a clone driver exports bundles. The
     * GitHub App installation is tried before a saved token.
     */
    .post("/:id/publish", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const result = await publishCard(ctx, db(c, ctx), feature, actor(c), (task) => deferAfterCommit(c, async () => task()));
      if ("refused" in result) return c.json({ error: result.refused }, 409);
      return c.json(result);
    })
    /** Its own request: it costs a GitHub round trip per pull request. */
    .get("/:id/merge-status", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const rows = c.req.query("history") === "all"
        ? await featurePullRequestHistory(db(c, ctx), feature)
        : await featurePullRequestTargets(db(c, ctx), feature);
      if (rows.length === 0) return c.json([]);
      const connection = await githubConnectionFor(ctx, feature.organizationId, db(c, ctx));
      const states = await readMergeStates(connection, rows);
      // defaultBranch is the resolve route's business and is dropped here.
      return c.json(states.map(({ defaultBranch, ...pr }) => pr));
    })
    /** How every pull request the card ever opened ended, not only the live ones. */
    .get("/:id/pull-request-status", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const history = await featurePullRequestHistory(db(c, ctx), feature);
      const urls = new Set(history.map((pr) => pr.url));
      const current = await featurePullRequestTargets(db(c, ctx), feature);
      const rows = [...history, ...current.filter((pr) => !urls.has(pr.url))];
      if (rows.length === 0) return c.json([]);
      const connection = await githubConnectionFor(ctx, feature.organizationId, db(c, ctx));
      const states = await readPullRequestStates(connection, rows);
      const ended = (state: "merged" | "closed") => states.filter((pr) => pr.state === state).map((pr) => pr.url);
      const merged = ended("merged");
      if (merged.length > 0) {
        const by = actor(c);
        // A merge on GitHub is often seen here first. Not awaited: letting a held agent go takes seconds.
        deferAfterCommit(c, async () => {
          void (async () => {
            await recordEnded(ctx.db, feature.id, merged, "merged");
            await recordEnded(ctx.db, feature.id, ended("closed"), "closed");
            await finishMergedSession(ctx, feature.id, by);
          })().catch((err: unknown) => console.warn(`could not finish merged session ${feature.id}:`, err));
        });
      }
      return c.json(states);
    })
    .get("/:id/check-status", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      const rows = c.req.query("history") === "all"
        ? await featurePullRequestHistory(db(c, ctx), feature)
        : await featurePullRequestTargets(db(c, ctx), feature);
      if (rows.length === 0) return c.json([]);
      const connection = await githubConnectionFor(ctx, feature.organizationId, db(c, ctx));
      const states = await readCheckStates(connection, rows);
      return c.json(states);
    })
    /**
     * Merges the card's open pull requests. A session whose pull requests all
     * merged, with no agent working, is finished: its work has landed.
     */
    .post("/:id/merge", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (!(await mayMerge(ctx, c, feature))) {
        return c.json({ error: "Only the project's owner or a team owner or admin can merge from Bento." }, 403);
      }
      const rows = await featurePullRequestTargets(db(c, ctx), feature);
      if (rows.length === 0) return c.json({ error: "This card has no open pull request." }, 409);
      const connection = await githubConnectionFor(ctx, feature.organizationId, db(c, ctx));
      const merge = connection?.mergePullRequest?.bind(connection);
      if (!merge) return c.json({ error: "Connect GitHub to merge from Bento." }, 409);
      const by = actor(c);
      // GitHub is asked once the request's transaction has let its connection go.
      respondAfterCommit(c, async () => {
        const results = await Promise.all(
          rows.map(async (row) => {
            const parsed = parseRepoUrl(row.repoUrl);
            const base = { number: row.number, url: row.url };
            if (!parsed) return { ...base, merged: false, reason: "The repository's address is not a GitHub one." };
            try {
              return { ...base, ...(await merge({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number })) };
            } catch (err) {
              return { ...base, merged: false, reason: err instanceof Error ? err.message : "GitHub could not be reached." };
            }
          }),
        );
        await recordEnded(ctx.db, feature.id, results.filter((r) => r.merged).map((r) => r.url), "merged");
        // A pull request closed without merging is not waited for: another repository's may carry the work.
        const live = results.filter((r) => !("closed" in r && r.closed));
        let finished = false;
        if (live.length > 0 && live.every((r) => r.merged) && feature.status !== "cancelled" && isSessionCard(feature) && !isCoordinatorCard(feature)) {
          const agent = await releaseHeldRuns(ctx, feature.id);
          finished = agent === "idle" && (await finishFeature(ctx, feature.id, by)) !== null;
        }
        return Response.json({ results, finished });
      });
      return c.json({ results: [], finished: false });
    })
    /** Checks are re-read here, so a stale drawer cannot start a run nothing needs. */
    .post("/:id/fix-ci-tests", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      if (!feature.branchName) {
        return c.json({ error: "this card has no branch yet; run an agent on it first" }, 409);
      }
      const rows = await featurePullRequestTargets(db(c, ctx), feature);
      if (rows.length === 0) {
        return c.json({ error: "this card has no pull request yet; publish it first" }, 409);
      }
      const connection = await githubConnectionFor(ctx, feature.organizationId, db(c, ctx));
      if (!connection) {
        return c.json({ error: GITHUB_NOT_CONNECTED }, 409);
      }
      const states = await readCheckStates(connection, rows);
      const failing = states.filter((pr) => pr.state === "failed");
      if (failing.length === 0) {
        return c.json(
          {
            error: states.some((pr) => pr.state === "unknown")
              ? "GitHub check status could not be read for this card's pull requests. Try again in a moment."
              : states.some((pr) => pr.state === "pending")
                ? "CI checks are still running on this card's pull requests."
                : "GitHub reports no failing CI checks on this card's pull requests",
          },
          409,
        );
      }

      const result = await startFeatureFollowUpRun(
        ctx,
        db(c, ctx),
        feature,
        buildCiFixPrompt(failing),
        actor(c),
        "stage",
        (task) => deferAfterCommit(c, async () => task()),
      );
      if (!result.ok) {
        return c.json(
          { error: result.error, ...(result.code ? { code: result.code } : {}) },
          result.status,
        );
      }
      return c.json(result.run, 201);
    })
    /**
     * Starts a run in which the stage's agent rebases onto the latest base
     * and resolves conflicts. The agent only commits: the server pushes with
     * force-with-lease, which the "rebase" kind makes run-executor do
     * whatever the stage's setting. Conflicts are re-read from GitHub here.
     */
    .post("/:id/resolve-conflicts", async (c) => {
      const feature = await getAccessibleFeature(ctx, c, c.req.param("id"));
      if (!feature) return c.json({ error: "not found" }, 404);
      if (feature.status === "done" || feature.status === "cancelled") {
        return c.json({ error: `feature is ${feature.status}; reopen it first` }, 409);
      }
      if (!feature.branchName) {
        return c.json({ error: "this card has no branch yet; run an agent on it first" }, 409);
      }
      const rows = await featurePullRequestTargets(db(c, ctx), feature);
      if (rows.length === 0) {
        return c.json({ error: "this card has no pull request yet; publish it first" }, 409);
      }
      const connection = await githubConnectionFor(ctx, feature.organizationId, db(c, ctx));
      if (!connection) {
        return c.json({ error: GITHUB_NOT_CONNECTED }, 409);
      }
      const states = await readMergeStates(connection, rows);
      const conflicted = states.filter((pr) => pr.state === "conflicted");
      if (conflicted.length === 0) {
        // "unknown" is not "clean": GitHub may still be computing, or the
        // read failed.
        return c.json(
          {
            error: states.some((pr) => pr.state === "unknown")
              ? "GitHub has not finished computing mergeability for this card's pull requests, or the state could not be read. Try again in a moment."
              : "GitHub reports no merge conflicts on this card's pull requests",
          },
          409,
        );
      }

      const result = await startFeatureRebaseRun(
        ctx,
        db(c, ctx),
        feature,
        buildConflictResolutionPrompt(feature.branchName, conflicted),
        actor(c),
        (task) => deferAfterCommit(c, async () => task()),
      );
      if (!result.ok) {
        return c.json(
          { error: result.error, ...(result.code ? { code: result.code } : {}) },
          result.status,
        );
      }
      return c.json(result.run, 201);
    })
    .post("/:id/link-pr", zValidator("json", z.object({ prNumber: z.number().int().positive() })), async (c) => {
      if (!(await getAccessibleFeature(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const [updated] = await db(c, ctx)
        .update(features)
        .set({ prNumber: c.req.valid("json").prNumber, updatedAt: new Date() })
        .where(eq(features.id, c.req.param("id")))
        .returning();
      if (!updated) return c.json({ error: "not found" }, 404);
      await ctx.boss.send("gate.evaluate", { featureId: updated.id });
      return c.json(updated);
    })
    .get("/:id/history", async (c) => {
      if (!(await getAccessibleFeature(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const rows = await featureHistory(c, ctx, c.req.param("id"));
      return c.json(
        rows.map(({ event, actorName, actorEmail }) => ({
          ...event,
          actorName: actorName ?? null,
          actorEmail: actorEmail ?? null,
        })),
      );
    })
    /** Stage moves only. Kept for clients written before the history view. */
    .get("/:id/transitions", async (c) => {
      if (!(await getAccessibleFeature(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx)
        .select()
        .from(featureEvents)
        .where(and(eq(featureEvents.featureId, c.req.param("id"))))
        .orderBy(asc(featureEvents.at));
      return c.json(rows);
    });
}

/** Merging writes to a default branch, which GitHub's own rights do not check when Bento's credential does it. */
async function mayMerge(ctx: AppContext, c: Context, feature: { projectId: string; organizationId: string | null }): Promise<boolean> {
  if (ctx.env.BENTO_MODE !== "multi") return true;
  const tx = db(c, ctx);
  const [project] = await tx.select({ ownerId: projects.ownerId }).from(projects).where(eq(projects.id, feature.projectId)).limit(1);
  if (project?.ownerId === actor(c)) return true;
  if (!feature.organizationId) return false;
  const [membership] = await tx
    .select({ role: member.role })
    .from(member)
    .where(and(eq(member.userId, actor(c)), eq(member.organizationId, feature.organizationId)))
    .limit(1);
  return membership?.role === "owner" || membership?.role === "admin";
}
