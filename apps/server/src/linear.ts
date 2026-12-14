import { and, asc, eq, isNotNull, isNull } from "drizzle-orm";
import { features, linearConnections, linearIssueLinks, pipelines, projects } from "@bento/db";
import { LinearClient, type LinearIssue, type LinearWorkflowState } from "@bento/linear";
import type { AppContext } from "./context.js";

export type LinearConnectionRow = typeof linearConnections.$inferSelect;

export function linearOrgFilter(organizationId: string | null) {
  return organizationId
    ? eq(linearConnections.organizationId, organizationId)
    : isNull(linearConnections.organizationId);
}

export async function linearConnectionRow(
  ctx: AppContext,
  organizationId: string | null,
): Promise<LinearConnectionRow | null> {
  const [row] = await ctx.db
    .select()
    .from(linearConnections)
    .where(linearOrgFilter(organizationId))
    .limit(1);
  return row ?? null;
}

/** The Linear client for one tenant. The key never enters an agent's environment. */
export async function linearConnectionFor(
  ctx: AppContext,
  organizationId: string | null,
): Promise<{ client: LinearClient; connection: LinearConnectionRow } | null> {
  const connection = await linearConnectionRow(ctx, organizationId);
  if (!connection) return null;
  try {
    return { client: new LinearClient(ctx.secretBox.decrypt(connection.encryptedApiKey)), connection };
  } catch {
    // Encrypted under a rotated key: treat as not connected and let the
    // UI ask for the key again.
    return null;
  }
}

export type ProjectLinearSettings = Pick<
  typeof projects.$inferSelect,
  "linearCreateIssues" | "linearTeamId" | "linearProjectId"
>;

/**
 * Where a card files its issue, or null. The team mapped to the project wins,
 * then the project's default. The Linear project is attached only with the
 * default team, which it belongs to.
 */
export function resolveIssueTarget(
  project: ProjectLinearSettings,
  mappedTeamId: string | null,
): { teamId: string; projectId: string | null } | null {
  if (!project.linearCreateIssues) return null;
  const teamId = mappedTeamId ?? project.linearTeamId;
  if (!teamId) return null;
  const sameTeam = teamId === project.linearTeamId;
  return { teamId, projectId: sameTeam ? (project.linearProjectId ?? null) : null };
}

export type LinearImportSource = Pick<
  typeof projects.$inferSelect,
  "id" | "linearImportTeamId" | "linearImportProjectId"
>;

/** The project following the issue's Linear project. Pass sources oldest first. */
export function pickImportProject(
  sources: LinearImportSource[],
  issue: { teamId: string; projectId?: string | null | undefined },
): string | null {
  if (!issue.projectId) return null;
  return (
    sources.find(
      (s) => s.linearImportTeamId === issue.teamId && s.linearImportProjectId === issue.projectId,
    )?.id ?? null
  );
}

export async function linearImportSources(
  ctx: AppContext,
  organizationId: string | null,
): Promise<{ id: string; linearImportTeamId: string; linearImportProjectId: string }[]> {
  const rows = await ctx.db
    .select({
      id: projects.id,
      linearImportTeamId: projects.linearImportTeamId,
      linearImportProjectId: projects.linearImportProjectId,
    })
    .from(projects)
    .where(
      and(
        organizationId ? eq(projects.organizationId, organizationId) : isNull(projects.organizationId),
        isNotNull(projects.linearImportTeamId),
        isNotNull(projects.linearImportProjectId),
      ),
    )
    .orderBy(asc(projects.createdAt), asc(projects.id));
  return rows.flatMap((row) =>
    row.linearImportTeamId && row.linearImportProjectId
      ? [{ id: row.id, linearImportTeamId: row.linearImportTeamId, linearImportProjectId: row.linearImportProjectId }]
      : [],
  );
}

export function stateTypeForStatus(status: string): string | null {
  switch (status) {
    case "backlog":
      return "backlog";
    case "active":
    case "gated":
      return "started";
    case "done":
      return "completed";
    case "cancelled":
      return "canceled";
    default:
      return null;
  }
}

/** Fallbacks when a team lacks the wanted state type. None left: comment only. */
const STATE_TYPE_FALLBACKS: Record<string, string[]> = {
  backlog: ["backlog", "unstarted"],
  started: ["started", "unstarted"],
  completed: ["completed"],
  canceled: ["canceled"],
};

export async function resolveTeamState(
  client: LinearClient,
  teamId: string,
  type: string,
): Promise<LinearWorkflowState | null> {
  const states = await client.teamStates(teamId);
  for (const candidate of STATE_TYPE_FALLBACKS[type] ?? [type]) {
    const match = states
      .filter((s) => s.type === candidate)
      .sort((a, b) => a.position - b.position)[0];
    if (match) return match;
  }
  return null;
}

/**
 * Imports one Linear issue as a backlog feature plus its link row; the unique
 * issue index makes a repeat a no-op. Returns null when already imported or
 * the project has no pipeline.
 */
export async function importLinearIssue(
  ctx: AppContext,
  options: {
    organizationId: string | null;
    projectId: string;
    issue: Pick<LinearIssue, "id" | "identifier" | "title" | "url"> & {
      description?: string | null;
      team?: { id: string } | null;
      teamId?: string;
    };
  },
): Promise<string | null> {
  const { issue } = options;
  const [existing] = await ctx.db
    .select({ id: linearIssueLinks.id })
    .from(linearIssueLinks)
    .where(
      and(
        options.organizationId
          ? eq(linearIssueLinks.organizationId, options.organizationId)
          : isNull(linearIssueLinks.organizationId),
        eq(linearIssueLinks.linearIssueId, issue.id),
      ),
    )
    .limit(1);
  if (existing) return null;

  const [pipeline] = await ctx.db
    .select({ id: pipelines.id })
    .from(pipelines)
    .where(eq(pipelines.projectId, options.projectId))
    .limit(1);
  if (!pipeline) return null;

  const description = [issue.description?.trim(), issue.url].filter(Boolean).join("\n\n");
  const [feature] = await ctx.db
    .insert(features)
    .values({
      projectId: options.projectId,
      pipelineId: pipeline.id,
      title: issue.title,
      description,
    })
    .returning({ id: features.id });
  if (!feature) return null;

  try {
    await ctx.db
      .insert(linearIssueLinks)
      .values({
        featureId: feature.id,
        linearIssueId: issue.id,
        linearIssueIdentifier: issue.identifier,
        linearIssueUrl: issue.url,
        linearTeamId: issue.team?.id ?? issue.teamId ?? "",
      })
      .onConflictDoNothing();
  } catch {
    // A concurrent import won the race; remove the duplicate feature.
    await ctx.db.delete(features).where(eq(features.id, feature.id));
    return null;
  }
  const [link] = await ctx.db
    .select({ featureId: linearIssueLinks.featureId })
    .from(linearIssueLinks)
    .where(eq(linearIssueLinks.linearIssueId, issue.id))
    .limit(1);
  if (link && link.featureId !== feature.id) {
    // onConflictDoNothing swallowed a concurrent duplicate: the feature has
    // no link, so remove it.
    await ctx.db.delete(features).where(eq(features.id, feature.id));
    return null;
  }
  return feature.id;
}
