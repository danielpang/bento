/** Wording shared by the console's disabled Delete button and the server's refusal. */

export function parentDeleteRefusal(children: number): string {
  return children === 1
    ? "This card was split into 1 other card. Delete or finish that card first."
    : `This card was split into ${children} other cards. Delete or finish those cards first.`;
}

/**
 * The parent card's badge. Tone is worst news first: a failed part, then a
 * moving one, then all done.
 */
export type ChildTone = "failed" | "running" | "done" | "idle";

export interface ChildStats {
  total: number;
  running: number;
  failed: number;
  done: number;
}

export function childTone(stats: ChildStats): ChildTone {
  if (stats.failed > 0) return "failed";
  if (stats.running > 0) return "running";
  if (stats.total > 0 && stats.done === stats.total) return "done";
  return "idle";
}

export function childBadgeLabel(stats: ChildStats): string {
  const parts = stats.total === 1 ? "1 part" : `${stats.total} parts`;
  if (stats.failed > 0) return `${parts}, ${stats.failed} failed`;
  if (stats.running > 0) return `${parts}, ${stats.running} running`;
  if (stats.total > 0 && stats.done === stats.total) return `${parts}, all done`;
  return parts;
}

/**
 * A card with parts is the root even when it is itself a part. A card with
 * none walks up.
 */
export function relatedRootId(
  card: { id: string; parentId?: string | null },
  cards: { id: string; parentId?: string | null }[],
): string {
  if (cards.some((other) => other.parentId === card.id)) return card.id;
  return card.parentId ?? card.id;
}

/** Derived from the board's own cards, so the badge needs no request of its own. */
export function childStatsFrom(
  parentId: string,
  cards: { id: string; parentId?: string | null; status: string }[],
  runStatusById: Record<string, string | undefined>,
): ChildStats {
  const children = cards.filter((card) => card.parentId === parentId);
  const stats: ChildStats = { total: children.length, running: 0, failed: 0, done: 0 };
  for (const child of children) {
    const run = runStatusById[child.id];
    // A card's own status outranks its last run.
    if (child.status === "done" || child.status === "cancelled") {
      stats.done += 1;
      continue;
    }
    if (run === "queued" || run === "starting" || run === "running") stats.running += 1;
    else if (run === "failed") stats.failed += 1;
  }
  return stats;
}

export const SESSION_TITLE_MAX = 80;

/** The first non-empty line of what the person said, cut at a word. */
export function sessionTitle(prompt: string, fallback = "New session"): string {
  const line = prompt.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const flat = line.replace(/\s+/g, " ");
  if (flat.length <= SESSION_TITLE_MAX) return flat || fallback;
  const cut = flat.slice(0, SESSION_TITLE_MAX - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > SESSION_TITLE_MAX / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
