import type { FeatureSpend } from "@bento/api-client";

export type SpendSort = "spend-desc" | "spend-asc" | "title-asc" | "title-desc";

/** Highest measured first. Null (no cost printed) sorts last, never as zero. */
export function compareFeatureSpend(a: FeatureSpend, b: FeatureSpend, sort: SpendSort): number {
  if (sort === "title-asc" || sort === "title-desc") {
    const titles = a.title.localeCompare(b.title);
    return sort === "title-desc" ? -titles : titles;
  }
  const aVal = a.costUsd;
  const bVal = b.costUsd;
  if (aVal === null && bVal === null) return a.title.localeCompare(b.title);
  if (aVal === null) return 1;
  if (bVal === null) return -1;
  const diff = sort === "spend-desc" ? bVal - aVal : aVal - bVal;
  return diff !== 0 ? diff : a.title.localeCompare(b.title);
}

/** A dollar figure; under a cent prints as a floor, not "$0.00". */
export function spendFigure(usd: number): string {
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** What the spend column says, including how much of it is actually known. */
export function formatFeatureSpend(row: Pick<FeatureSpend, "runs" | "costUsd" | "runsWithoutCost">): string {
  if (row.runs === 0) return "No runs";
  if (row.costUsd === null) return "Not reported";
  const figure = spendFigure(row.costUsd);
  return row.runsWithoutCost > 0 ? `${figure}+` : figure;
}

/** A finished card's compact figure. Null for no cost or an in-progress card. */
export function formatCardSpend(
  row: Pick<FeatureSpend, "costUsd" | "runsWithoutCost"> | undefined,
): string | null {
  if (!row || row.costUsd === null) return null;
  const figure = spendFigure(row.costUsd);
  return row.runsWithoutCost > 0 ? `${figure}+` : figure;
}
