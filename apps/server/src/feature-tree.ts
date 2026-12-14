import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import { agentRuns, featurePullRequests, features, stages, type Db } from "@bento/db";
import { ACTIVE_RUN_STATUSES } from "./orchestrator/start-run.js";

/**
 * Cards that spawned other cards, modelled by `features.parent_id`. Holds the
 * rules the column cannot state, so the HTTP route and the MCP tool refuse
 * the same things. The edge is not a dependency or an ordering: every child
 * is an ordinary card.
 */

/**
 * How many children one card may spawn. A backstop against an agent that
 * splits everything, possibly through injected text.
 */
export const MAX_CHILDREN_PER_CARD = 20;

/**
 * How deep a chain of spawns may go, counting the root as depth 1. The
 * bounded walk also terminates on a cycle.
 */
export const MAX_PARENT_DEPTH = 3;

export const PARENT_NOT_FOUND = "that card is not in this project";
export const PARENT_TOO_DEEP = `cards can only be split ${MAX_PARENT_DEPTH} levels deep`;
export const PARENT_FULL = `that card already has ${MAX_CHILDREN_PER_CARD} children, which is the limit`;

/**
 * Why a card may not be given this parent, or null. The caller has already
 * checked access to the parent. Checked here: same project (the tenant column
 * and board query depend on it), bounded depth, and room under the child cap.
 */
export async function parentRefusal(
  db: Db,
  input: { parentId: string; projectId: string },
): Promise<string | null> {
  let currentId: string | null = input.parentId;
  let depth = 0;
  while (currentId) {
    depth += 1;
    // Compared against the depth the new row would take.
    if (depth >= MAX_PARENT_DEPTH) return PARENT_TOO_DEEP;
    const [row]: { parentId: string | null; projectId: string }[] = await db
      .select({ parentId: features.parentId, projectId: features.projectId })
      .from(features)
      .where(eq(features.id, currentId))
      .limit(1);
    if (!row) return PARENT_NOT_FOUND;
    if (row.projectId !== input.projectId) return PARENT_NOT_FOUND;
    currentId = row.parentId;
  }
  if ((await childCount(db, input.parentId)) >= MAX_CHILDREN_PER_CARD) return PARENT_FULL;
  return null;
}

export async function childCount(db: Pick<Db, "select">, featureId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(features)
    .where(eq(features.parentId, featureId));
  return row?.count ?? 0;
}

export interface RelatedCard {
  id: string;
  title: string;
  status: string;
  currentStageId: string | null;
  stageName: string | null;
  /** The newest run's status, or null for a card no agent has worked. */
  runStatus: string | null;
  /** Summed reported cost, null when no run reported one. */
  costUsd: number | null;
  prNumber: number | null;
  prUrl: string | null;
}

/**
 * The group a card belongs to: the parent and everything it spawned,
 * whichever end it is opened from. A card with its own parts is the root of
 * its group even when it has a parent. Read from the rows, so finished
 * children stay. Null when the card is neither parent nor child.
 */
export async function relatedGroup(
  db: Db,
  feature: { id: string; parentId: string | null },
): Promise<{ parent: RelatedCard; children: RelatedCard[]; partOf: RelatedCard | null } | null> {
  const spawned = await childCount(db, feature.id);
  const rootId = spawned > 0 ? feature.id : (feature.parentId ?? feature.id);
  // When this card is itself a parent, its own parent is not in the group.
  // Read here so the drawer can name it.
  const ancestorId = spawned > 0 ? feature.parentId : null;
  const rows = await db
    .select({ feature: features, stageName: stages.name })
    .from(features)
    .leftJoin(stages, eq(stages.id, features.currentStageId))
    .where(
      or(
        eq(features.id, rootId),
        eq(features.parentId, rootId),
        ...(ancestorId ? [eq(features.id, ancestorId)] : []),
      ),
    )
    // Creation order, so the view is stable between visits.
    .orderBy(asc(features.createdAt));
  const parentRow = rows.find((r) => r.feature.id === rootId);
  const childRows = rows.filter((r) => r.feature.parentId === rootId);
  // A child whose parent was deleted, or a card with no children: no group.
  if (!parentRow || childRows.length === 0) return null;

  const ids = rows.map((r) => r.feature.id);
  const [runRows, prRows] = await Promise.all([
    db
      .select({
        featureId: agentRuns.featureId,
        status: agentRuns.status,
        costUsd: agentRuns.costUsd,
        queuedAt: agentRuns.queuedAt,
      })
      .from(agentRuns)
      .where(inArray(agentRuns.featureId, ids))
      .orderBy(desc(agentRuns.queuedAt)),
    db
      .select()
      .from(featurePullRequests)
      .where(inArray(featurePullRequests.featureId, ids))
      .orderBy(asc(featurePullRequests.createdAt)),
  ]);

  // Keyed by the number the card mirrors, since a card has a row per
  // published branch. First match wins, because two repositories can hold the
  // same number. The oldest row is the fallback.
  const prByNumber = new Map<string, string>();
  const oldestPr = new Map<string, string>();
  for (const pr of prRows) {
    const owner = rows.find((r) => r.feature.id === pr.featureId);
    if (!owner) continue;
    if (!oldestPr.has(pr.featureId)) oldestPr.set(pr.featureId, pr.url);
    if (owner.feature.prNumber === pr.number && !prByNumber.has(pr.featureId)) {
      prByNumber.set(pr.featureId, pr.url);
    }
  }
  const prByFeature = new Map([...oldestPr, ...prByNumber]);

  const draw = (row: (typeof rows)[number]): RelatedCard => {
    const runs = runRows.filter((r) => r.featureId === row.feature.id);
    const reported = runs.filter((r) => r.costUsd !== null);
    return {
      id: row.feature.id,
      title: row.feature.title,
      status: row.feature.status,
      currentStageId: row.feature.currentStageId,
      stageName: row.stageName ?? null,
      runStatus: runs[0]?.status ?? null,
      costUsd: reported.length > 0 ? reported.reduce((sum, r) => sum + Number(r.costUsd), 0) : null,
      prNumber: row.feature.prNumber,
      prUrl: prByFeature.get(row.feature.id) ?? null,
    };
  };

  const ancestorRow = ancestorId ? rows.find((r) => r.feature.id === ancestorId) : undefined;
  return {
    parent: draw(parentRow),
    children: childRows.map(draw),
    partOf: ancestorRow ? draw(ancestorRow) : null,
  };
}

/**
 * The children of one card, as the agent that spawned them sees them, so a
 * re-queue does not file the same part twice.
 */
export async function childCardsFor(
  db: Db,
  parentId: string,
): Promise<{ id: string; title: string; status: string; stage: string | null; agentWorking: boolean }[]> {
  const rows = await db
    .select({ feature: features, stageName: stages.name })
    .from(features)
    .leftJoin(stages, eq(stages.id, features.currentStageId))
    .where(eq(features.parentId, parentId))
    .orderBy(asc(features.createdAt));
  if (rows.length === 0) return [];
  const active = await db
    .select({ featureId: agentRuns.featureId })
    .from(agentRuns)
    .where(
      and(
        inArray(
          agentRuns.featureId,
          rows.map((r) => r.feature.id),
        ),
        inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES]),
      ),
    );
  const working = new Set(active.map((r) => r.featureId));
  return rows.map((r) => ({
    id: r.feature.id,
    title: r.feature.title,
    status: r.feature.status,
    stage: r.stageName ?? null,
    agentWorking: working.has(r.feature.id),
  }));
}
