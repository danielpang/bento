import { and, asc, eq, isNull } from "drizzle-orm";
import { features, linearConnections, linearIssueLinks, linearTeamMappings, projects, stages } from "@bento/db";
import type { LinearClient, LinearWebhookIssue } from "@bento/linear";
import { captureJobErrors } from "../analytics.js";
import type { AppContext } from "../context.js";
import {
  importLinearIssue,
  linearConnectionFor,
  linearConnectionRow,
  linearImportSources,
  pickImportProject,
  resolveIssueTarget,
  resolveTeamState,
  stateTypeForStatus,
} from "../linear.js";
// The gate evaluator imports this module and this imports it back. The cycle
// is harmless only because both sides call each other at run time, never at
// load.
import { advanceFeature } from "./gate-evaluator.js";
import { INTERACTIVE_POLL_SECONDS } from "./queue.js";

const BENTO_LABEL = "bento";

/** Linear state types that are still waiting for work: what a followed Linear project imports. */
const OPEN_STATE_TYPES = ["triage", "backlog", "unstarted"];

function linkOrgFilter(organizationId: string | null) {
  return organizationId
    ? eq(linearIssueLinks.organizationId, organizationId)
    : isNull(linearIssueLinks.organizationId);
}

function mappingOrgFilter(organizationId: string | null) {
  return organizationId
    ? eq(linearTeamMappings.organizationId, organizationId)
    : isNull(linearTeamMappings.organizationId);
}

/**
 * Imports the open issues of each project's chosen Linear project. Runs from
 * Sync now and the cron sweep, for deployments no webhook reaches. A team
 * mapping alone imports nothing.
 */
export async function syncLinearBacklog(ctx: AppContext, organizationId: string | null): Promise<number> {
  const connection = await linearConnectionFor(ctx, organizationId);
  if (!connection) return 0;

  let imported = 0;
  let failure: unknown = null;
  for (const source of await linearImportSources(ctx, organizationId)) {
    // One source Linear refuses (a deleted project, lost access) must not
    // stop the others.
    try {
      imported += await syncImportSource(ctx, connection.client, organizationId, source);
    } catch (err) {
      failure ??= err;
    }
  }
  if (failure) throw failure;
  return imported;
}

async function syncImportSource(
  ctx: AppContext,
  client: LinearClient,
  organizationId: string | null,
  source: { id: string; linearImportTeamId: string; linearImportProjectId: string },
): Promise<number> {
  let imported = 0;
  let after: string | undefined;
  // Bounded paging so one enormous backlog cannot pin the worker.
  for (let page = 0; page < 20; page += 1) {
    const result = await client.issues({
      teamId: source.linearImportTeamId,
      projectId: source.linearImportProjectId,
      stateTypes: OPEN_STATE_TYPES,
      after,
    });
    for (const issue of result.issues) {
      const featureId = await importLinearIssue(ctx, { organizationId, projectId: source.id, issue });
      if (featureId) imported += 1;
    }
    if (!result.hasNextPage || !result.endCursor) break;
    after = result.endCursor;
  }
  return imported;
}

export async function linearConnectedOrgs(ctx: AppContext): Promise<(string | null)[]> {
  const rows = await ctx.db
    .select({ organizationId: linearConnections.organizationId })
    .from(linearConnections);
  return rows.map((row) => row.organizationId);
}

/**
 * Applies one verified webhook event, by the sweep's import rules plus the
 * bento label. Updates touch only the title, and the echo check ignores
 * Bento's own state pushes.
 */
export async function handleLinearInbound(
  ctx: AppContext,
  job: { organizationId: string | null; action: "create" | "update" | "remove"; issue: LinearWebhookIssue },
): Promise<void> {
  const { organizationId, action, issue } = job;

  const [link] = await ctx.db
    .select()
    .from(linearIssueLinks)
    .where(and(linkOrgFilter(organizationId), eq(linearIssueLinks.linearIssueId, issue.id)))
    .limit(1);

  if (action === "remove") {
    if (link) {
      await ctx.db
        .update(linearIssueLinks)
        .set({ stale: true, updatedAt: new Date() })
        .where(eq(linearIssueLinks.id, link.id));
    }
    return;
  }

  if (link) {
    const echo = issue.state?.type && issue.state.type === link.lastOutboundStateType;
    if (!echo && issue.title) {
      await ctx.db
        .update(features)
        .set({ title: issue.title, updatedAt: new Date() })
        .where(eq(features.id, link.featureId));
    }
    await ctx.db
      .update(linearIssueLinks)
      .set({ lastInboundUpdatedAt: new Date(), updatedAt: new Date() })
      .where(eq(linearIssueLinks.id, link.id));
    return;
  }

  if (!issue.title || !issue.identifier || !issue.url || !issue.teamId) return;
  const [mapping] = await ctx.db
    .select()
    .from(linearTeamMappings)
    .where(and(mappingOrgFilter(organizationId), eq(linearTeamMappings.linearTeamId, issue.teamId)))
    .limit(1);

  const hasBentoLabel = (issue.labels ?? []).some((label) => label.name.toLowerCase() === BENTO_LABEL);
  const isOpenState = !issue.state || OPEN_STATE_TYPES.includes(issue.state.type);
  const sourceProjectId = pickImportProject(await linearImportSources(ctx, organizationId), {
    teamId: issue.teamId,
    projectId: issue.projectId,
  });

  let projectId: string | null = null;
  if (hasBentoLabel) {
    // An issue in a followed Linear project belongs to that project whatever
    // its labels; the mapping and default place the rest.
    projectId = sourceProjectId ?? mapping?.projectId ?? (await defaultProjectFor(ctx, organizationId));
  } else if (sourceProjectId && isOpenState) {
    // An update counts too: moving an issue into a followed Linear project is
    // how most arrive.
    projectId = sourceProjectId;
  }
  if (!projectId) return;

  const featureId = await importLinearIssue(ctx, {
    organizationId,
    projectId,
    issue: {
      id: issue.id,
      identifier: issue.identifier,
      title: issue.title,
      url: issue.url,
      description: issue.description ?? null,
      teamId: issue.teamId,
    },
  });
  // Only a new card, and only on the create event: a dedupe or lost race
  // returns no id, and an update is an edit to an old ticket.
  if (featureId && action === "create") {
    await autoStartImportedFeature(ctx, { organizationId, projectId, featureId });
  }
}

/**
 * Advances a just-imported card into the first stage when its project asks.
 * Only the webhook's create event reaches here: the sweep would start every
 * old ticket at once.
 */
async function autoStartImportedFeature(
  ctx: AppContext,
  target: { organizationId: string | null; projectId: string; featureId: string },
): Promise<void> {
  const { organizationId, projectId, featureId } = target;
  try {
    const [project] = await ctx.db
      .select({ autoStartPipeline: projects.autoStartPipeline })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    if (!project?.autoStartPipeline) return;

    // A card leaving the backlog goes live, which the plan counts. Refused,
    // the import stays in the backlog.
    if (organizationId && ctx.entitlements) {
      const refusal = await ctx.entitlements.canActivateFeature(organizationId);
      if (refusal) {
        console.warn(`linear auto-start skipped for feature ${featureId}: ${refusal.reason}`);
        return;
      }
    }

    // expectedStageId null: only a card still in the backlog moves.
    await advanceFeature(ctx, featureId, "linear_auto", undefined, null);
  } catch (err) {
    // Failing to start the card must not fail the inbound job, whose retry
    // would find the issue linked and do nothing.
    console.error(`linear auto-start for feature ${featureId} failed:`, err);
  }
}

async function defaultProjectFor(ctx: AppContext, organizationId: string | null): Promise<string | null> {
  const [row] = await ctx.db
    .select({ defaultProjectId: linearConnections.defaultProjectId })
    .from(linearConnections)
    .where(
      organizationId
        ? eq(linearConnections.organizationId, organizationId)
        : isNull(linearConnections.organizationId),
    )
    .limit(1);
  return row?.defaultProjectId ?? null;
}

/**
 * Pushes one transition to the linked Linear issue: the mapped state and a
 * comment. lastOutboundStateType is written right after, so the echo is
 * recognized.
 */
export async function handleLinearOutbound(
  ctx: AppContext,
  job: { featureId: string; toStatus?: string | null; toStageId?: string | null },
): Promise<void> {
  const [link] = await ctx.db
    .select()
    .from(linearIssueLinks)
    .where(eq(linearIssueLinks.featureId, job.featureId))
    .limit(1);
  // A pending link names an issue that may not exist yet. The filing job
  // pushes the card's current state once it lands.
  if (!link || link.stale || link.pending) return;

  const connection = await linearConnectionFor(ctx, link.organizationId);
  if (!connection) return;

  const [feature] = await ctx.db.select().from(features).where(eq(features.id, job.featureId)).limit(1);
  if (!feature) return;

  const status = job.toStatus ?? feature.status;
  const targetType = stateTypeForStatus(status);

  if (targetType && targetType !== link.lastOutboundStateType && link.linearTeamId) {
    const state = await resolveTeamState(connection.client, link.linearTeamId, targetType);
    if (state) {
      await connection.client.updateIssueState(link.linearIssueId, state.id);
    }
    await ctx.db
      .update(linearIssueLinks)
      .set({ lastOutboundStateType: targetType, updatedAt: new Date() })
      .where(eq(linearIssueLinks.id, link.id));
  }

  let stageName: string | null = null;
  if (job.toStageId) {
    const [stage] = await ctx.db
      .select({ name: stages.name })
      .from(stages)
      .where(eq(stages.id, job.toStageId))
      .limit(1);
    stageName = stage?.name ?? null;
  }
  const comment = stageName
    ? `Bento moved this card to the ${stageName} stage.`
    : status === "done"
      // Not "every stage is complete": a card can be marked done from any
      // stage.
      ? "Bento finished this card."
      : status === "cancelled"
        ? "Bento cancelled this card."
        : status === "backlog"
          ? "Bento returned this card to the backlog."
          : null;
  if (comment) {
    await connection.client.createComment(link.linearIssueId, comment);
  }
}

/**
 * Files the Linear issue for a card created in Bento. Reserve, file, confirm:
 * a pending link claims an id Bento chooses, Linear creates under it (a
 * repeat is refused, so a retry adopts the first), then the link is
 * confirmed. The reservation also stops the webhook importing a second card.
 */
export async function handleLinearIssueCreate(
  ctx: AppContext,
  job: { featureId: string },
): Promise<void> {
  // The enqueue is deferred until the creating request commits, so a missing
  // feature was deleted since.
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, job.featureId)).limit(1);
  if (!feature) return;

  const [existing] = await ctx.db
    .select()
    .from(linearIssueLinks)
    .where(eq(linearIssueLinks.featureId, feature.id))
    .limit(1);
  if (existing && !existing.pending) return;

  const connection = await linearConnectionFor(ctx, feature.organizationId);
  if (!connection) return;

  const [project] = await ctx.db
    .select({
      linearCreateIssues: projects.linearCreateIssues,
      linearTeamId: projects.linearTeamId,
      linearProjectId: projects.linearProjectId,
    })
    .from(projects)
    .where(eq(projects.id, feature.projectId))
    .limit(1);
  if (!project) return;

  const [mapping] = await ctx.db
    .select({ linearTeamId: linearTeamMappings.linearTeamId })
    .from(linearTeamMappings)
    .where(
      and(
        mappingOrgFilter(feature.organizationId),
        eq(linearTeamMappings.projectId, feature.projectId),
      ),
    )
    // Two Linear teams can map to one project. The first mapping made wins,
    // every time.
    .orderBy(asc(linearTeamMappings.createdAt), asc(linearTeamMappings.id))
    .limit(1);

  // A reservation already chose a team and its issue may exist there, so a
  // retry keeps that choice even if the mappings changed.
  const target = resolveIssueTarget(
    project,
    existing?.linearTeamId ?? mapping?.linearTeamId ?? null,
  );
  if (!target) return;

  // The card's own id (a UUID, as Linear ids are), so the reservation and the
  // retry agree without storing anything extra.
  const issueId = existing?.linearIssueId ?? feature.id;

  if (!existing) {
    // lastOutboundStateType stays null: Linear chooses the state, so there is
    // no echo to recognize yet.
    const reserved = await ctx.db
      .insert(linearIssueLinks)
      .values({
        featureId: feature.id,
        linearIssueId: issueId,
        linearIssueIdentifier: "",
        linearIssueUrl: "",
        linearTeamId: target.teamId,
        pending: true,
      })
      .onConflictDoNothing()
      .returning({ id: linearIssueLinks.id });
    // Another attempt reserved it first; let that one finish.
    if (!reserved.length) return;
  }

  const issue = await fileIssue(connection.client, issueId, {
    teamId: target.teamId,
    title: feature.title,
    description: feature.description || undefined,
    projectId: target.projectId ?? undefined,
  });

  await ctx.db
    .update(linearIssueLinks)
    .set({
      linearIssueIdentifier: issue.identifier,
      linearIssueUrl: issue.url,
      pending: false,
      updatedAt: new Date(),
    })
    .where(eq(linearIssueLinks.featureId, feature.id));

  // The card may have started while this job waited, and those transitions
  // found no link to push through.
  const [current] = await ctx.db
    .select({ status: features.status, currentStageId: features.currentStageId })
    .from(features)
    .where(eq(features.id, feature.id))
    .limit(1);
  if (current && current.status !== "backlog") {
    await queueLinearOutbound(ctx, {
      featureId: feature.id,
      toStatus: current.status,
      toStageId: current.currentStageId,
    });
  }
}

/**
 * Creates the issue, or adopts the one an earlier attempt filed, by asking
 * for the id: an error message cannot be trusted to say which happened.
 */
async function fileIssue(
  client: LinearClient,
  id: string,
  input: { teamId: string; title: string; description?: string | undefined; projectId?: string | undefined },
): Promise<{ identifier: string; url: string }> {
  try {
    return await client.createIssue({ id, ...input });
  } catch (err) {
    const already = await client.issue(id).catch(() => null);
    if (already) return already;
    throw err;
  }
}

/** Called from the create card route. Skips when Linear or issue creation is off. */
export async function queueLinearIssueCreate(
  ctx: AppContext,
  feature: { id: string; organizationId: string | null; projectId: string },
): Promise<void> {
  try {
    const connection = await linearConnectionRow(ctx, feature.organizationId);
    if (!connection) return;
    const [project] = await ctx.db
      .select({ linearCreateIssues: projects.linearCreateIssues })
      .from(projects)
      .where(eq(projects.id, feature.projectId))
      .limit(1);
    if (!project?.linearCreateIssues) return;
    await ctx.boss.send("linear.create-issue", { featureId: feature.id });
  } catch (err) {
    // A failed enqueue must never cost someone the card they just made.
    console.error(`linear.create-issue enqueue for ${feature.id} failed:`, err);
  }
}

/** Called from queueFeatureEventFollowUps. Skips cards with no link. */
export async function queueLinearOutbound(
  ctx: AppContext,
  event: { featureId: string; toStatus?: string | null | undefined; toStageId?: string | null | undefined },
): Promise<void> {
  try {
    const [link] = await ctx.db
      .select({ id: linearIssueLinks.id, pending: linearIssueLinks.pending })
      .from(linearIssueLinks)
      .where(eq(linearIssueLinks.featureId, event.featureId))
      .limit(1);
    if (!link || link.pending) return;
    await ctx.boss.send("linear.outbound", {
      featureId: event.featureId,
      toStatus: event.toStatus ?? null,
      toStageId: event.toStageId ?? null,
    });
  } catch (err) {
    // Linear mirroring must never block the board transition itself.
    console.error(`linear.outbound enqueue for ${event.featureId} failed:`, err);
    ctx.analytics?.captureException(err, null, null, { feature_id: event.featureId, queue: "linear.outbound" });
  }
}

export async function registerLinearJobs(ctx: AppContext): Promise<void> {
  await ctx.boss.createQueue("linear.backlog-sync");
  await ctx.boss.createQueue("linear.inbound");
  await ctx.boss.createQueue("linear.outbound");
  await ctx.boss.createQueue("linear.create-issue");

  await ctx.boss.work<{ organizationId: string | null }>("linear.backlog-sync", async (jobs) => {
    for (const job of jobs) {
      try {
        await syncLinearBacklog(ctx, job.data.organizationId);
      } catch (err) {
        console.error("linear.backlog-sync failed:", err);
        ctx.analytics?.captureException(err, null, null, { queue: "linear.backlog-sync" });
        throw err;
      }
    }
  });

  // Webhook fallback: deployments Linear cannot reach still converge.
  await ctx.boss.createQueue("linear.sweep");
  await ctx.boss.schedule("linear.sweep", "*/15 * * * *");
  await ctx.boss.work("linear.sweep", captureJobErrors(ctx.analytics, "linear.sweep", async () => {
    for (const organizationId of await linearConnectedOrgs(ctx)) {
      await ctx.boss.send("linear.backlog-sync", { organizationId });
    }
  }));

  // A person is waiting on these, so they use the two second pace of
  // gate.evaluate. The backlog sweep keeps the slow default.
  await ctx.boss.work<Parameters<typeof handleLinearInbound>[1]>("linear.inbound", { pollingIntervalSeconds: INTERACTIVE_POLL_SECONDS }, async (jobs) => {
    for (const job of jobs) {
      try {
        await handleLinearInbound(ctx, job.data);
      } catch (err) {
        console.error("linear.inbound failed:", err);
        ctx.analytics?.captureException(err, null, null, { queue: "linear.inbound" });
        throw err;
      }
    }
  });

  await ctx.boss.work<Parameters<typeof handleLinearIssueCreate>[1]>("linear.create-issue", { pollingIntervalSeconds: INTERACTIVE_POLL_SECONDS }, async (jobs) => {
    for (const job of jobs) {
      try {
        await handleLinearIssueCreate(ctx, job.data);
      } catch (err) {
        console.error(`linear.create-issue ${job.data.featureId} failed:`, err);
        ctx.analytics?.captureException(err, null, null, { queue: "linear.create-issue", feature_id: job.data.featureId });
        throw err;
      }
    }
  });

  await ctx.boss.work<Parameters<typeof handleLinearOutbound>[1]>("linear.outbound", { pollingIntervalSeconds: INTERACTIVE_POLL_SECONDS }, async (jobs) => {
    for (const job of jobs) {
      try {
        await handleLinearOutbound(ctx, job.data);
      } catch (err) {
        console.error(`linear.outbound ${job.data.featureId} failed:`, err);
        ctx.analytics?.captureException(err, null, null, { queue: "linear.outbound", feature_id: job.data.featureId });
        throw err;
      }
    }
  });
}
