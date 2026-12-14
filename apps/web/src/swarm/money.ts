import type { SpendTier, SwarmSpend } from "./types.js";
import { SPEND_TIERS } from "./layout.js";

/**
 * Swarm spend by confidence: measured (tool reported cost), estimated (tokens
 * at a published rate), unknown. The legacy assumed field is never shown or
 * counted.
 */

export interface SpendPart {
  tier: SpendTier;
  usd: number;
  label: string;
  note: string;
}

const LABELS: Record<SpendTier, string> = {
  measured: "measured",
  estimated: "estimated",
  assumed: "assumed",
  notional: "notional",
};

const NOTES: Record<SpendTier, string> = {
  measured: "Reported by the tool itself.",
  estimated: "Worked out from the tokens this tool printed, at its published rate.",
  assumed: "Legacy synthetic cost. No new runs receive this tier.",
  notional: "A list price for work a subscription had already paid for. The budget does not count it.",
};

export function tierLabel(tier: SpendTier): string {
  return LABELS[tier];
}

export function tierNote(tier: SpendTier): string {
  return NOTES[tier];
}

export function spendParts(spend: SwarmSpend): SpendPart[] {
  return SPEND_TIERS.map((tier) => ({
    tier,
    usd: usdFor(spend, tier),
    label: LABELS[tier],
    note: NOTES[tier],
  }));
}

export function usdFor(spend: SwarmSpend, tier: SpendTier): number {
  if (tier === "measured") return spend.measuredUsd;
  if (tier === "estimated") return spend.estimatedUsd;
  if (tier === "assumed") return spend.assumedUsd;
  return spend.notionalUsd;
}

/**
 * What the budget counts: the two priced tiers. Use this for every comparison
 * with the cap.
 */
export function cappedUsd(spend: SwarmSpend): number {
  return spend.measuredUsd + spend.estimatedUsd;
}

/** Measured and estimated only, matching `cappedUsd`. */
export function hasReportedSpend(spend: SwarmSpend): boolean {
  return cappedUsd(spend) > 0;
}

/** Hidden only when nothing was reported and there is no budget. */
export function showSwarmSpend(spend: SwarmSpend, budgetUsd: number | null): boolean {
  return budgetUsd !== null || hasReportedSpend(spend);
}

/**
 * Whether any run borrowed a logged in agent session (local only). The cap
 * then warns instead of stopping.
 */
export function isNotional(spend: SwarmSpend): boolean {
  return spend.notionalUsd > 0;
}

export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return "$0.00";
  if (usd > 0 && usd < 0.005) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** The header's spend line: one figure per tier. */
export function spendLine(spend: SwarmSpend): string {
  return spendParts(spend)
    .map((part) => `${formatUsd(part.usd)} ${part.label}`)
    .join(", ");
}

/** The line for a node. Zero tiers are dropped here and only here. */
export function nodeSpendLine(spend: SwarmSpend): string {
  const spent = spendParts(spend).filter((part) => part.usd > 0);
  if (spent.length === 0) return "";
  return spent.map((part) => `${formatUsd(part.usd)} ${part.label}`).join(", ");
}

export function nodeSpendChip(spend: SwarmSpend): { text: string; title: string } | null {
  const spent = spendParts(spend).filter((part) => part.usd > 0);
  if (spent.length === 0) return null;
  const lead = spent[0]!;
  return {
    // A plus, not a sum: the other tiers are in the title and the drawer.
    text: spent.length > 1 ? `${formatUsd(lead.usd)}+` : formatUsd(lead.usd),
    title: spent.map((part) => `${formatUsd(part.usd)} ${part.label}. ${part.note}`).join(" "),
  };
}

export interface CapSegment extends SpendPart {
  ratio: number;
}

export interface CapUse {
  segments: CapSegment[];
  capUsd: number | null;
  capLine: string;
  /** Budgeted spend (measured plus estimated, as on the server) reached the cap. */
  spent: boolean;
  notional: boolean;
}

/** One segment per tier, each against the cap. Deliberately no single fill. */
export function capUse(spend: SwarmSpend, capUsd: number | null): CapUse {
  const parts = spendParts(spend);
  const segments = parts.map((part) => ({
    ...part,
    ratio: capUsd && capUsd > 0 ? Math.min(1, Math.max(0, part.usd / capUsd)) : 0,
  }));
  return {
    segments,
    capUsd,
    capLine: capUsd === null ? "no cap set" : `against a ${formatUsd(capUsd)} cap`,
    spent: capUsd !== null && capUsd > 0 && cappedUsd(spend) >= capUsd,
    notional: isNotional(spend),
  };
}

/** The estimate line. Says what it counts. */
export function estimateLine(spend: SwarmSpend, leaves: number): string {
  const tasks = `${leaves} ${leaves === 1 ? "task" : "tasks"}`;
  /* Unlike spend, a forecast omits zero tiers. */
  return `About ${nodeSpendLine(spend) || formatUsd(0)} over ${tasks}.`;
}
