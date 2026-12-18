import { stat } from "node:fs/promises";
import { and, eq, isNotNull, lt } from "drizzle-orm";
import { features, repositories } from "@bento/db";
import type { AppContext } from "../context.js";
import { MOVED_WORKSPACE_KEEP_MS } from "./lock.js";

/**
 * Removes the worktrees of cards that moved to another machine more than
 * MOVED_WORKSPACE_KEEP_MS ago. Until then they stay, so nothing the move
 * missed is lost at once.
 */
export async function reapMovedCardWorkspaces(ctx: AppContext, now = new Date()): Promise<void> {
  const cutoff = new Date(now.getTime() - MOVED_WORKSPACE_KEEP_MS);
  const moved = await ctx.db
    .select({ id: features.id, projectId: features.projectId })
    .from(features)
    .where(and(isNotNull(features.movedTo), lt(features.movedAt, cutoff)));
  for (const card of moved) {
    const there = await stat(ctx.worktrees.workspacePath(card.id)).then(() => true, () => false);
    if (!there) continue;
    try {
      const repos = await ctx.db
        .select({ name: repositories.name, localPath: repositories.localPath })
        .from(repositories)
        .where(eq(repositories.projectId, card.projectId));
      // Under the card's row lock, which an import takes: a card that came back keeps its worktree.
      await ctx.db.transaction(async (tx) => {
        const [still] = await tx
          .select({ id: features.id })
          .from(features)
          .where(and(eq(features.id, card.id), isNotNull(features.movedTo), lt(features.movedAt, cutoff)))
          .for("update");
        if (still) await ctx.worktrees.removeWorkspace(repos, card.id);
      });
    } catch (err) {
      console.warn(`could not remove the worktree of moved card ${card.id}:`, err);
    }
  }
}
