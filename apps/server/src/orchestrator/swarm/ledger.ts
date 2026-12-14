import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { agentProfiles, agentRuns, swarmTasks, swarms, type Db } from "@bento/db";
import { modelPrice, routesToOllama, type ModelPrice } from "@bento/core";

/**
 * What a run cost, by tier: "measured" (the tool printed a price),
 * "estimated" (priced from reported tokens), "notional" (a list price a
 * shared subscription already paid). Only the first two count toward a
 * swarm's budget. A tool that reports nothing has unknown cost.
 */

export type CostTier = "measured" | "estimated" | "notional";

export interface ReportedUsage {
  costUsd?: number | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
}

export interface ChargeInput {
  reported: ReportedUsage;
  price?: ModelPrice | undefined;
  sharedAgentAuth: boolean;
}

export interface RunCharge {
  tier: CostTier;
  usd: number;
  inputTokens: number | null;
  outputTokens: number | null;
  pricePerMtok: ModelPrice | null;
}

const PER_MTOK = 1_000_000;

/**
 * Resolves one run's charge: a printed price beats one worked out from
 * tokens, and neither means unknown. Shared agent auth changes only the tier.
 */
export function resolveCharge(input: ChargeInput): RunCharge | null {
  const notional = input.sharedAgentAuth;
  const reportedCost = input.reported.costUsd;
  if (typeof reportedCost === "number" && Number.isFinite(reportedCost) && reportedCost >= 0) {
    return {
      tier: notional ? "notional" : "measured",
      usd: reportedCost,
      inputTokens: tokenCount(input.reported.inputTokens),
      outputTokens: tokenCount(input.reported.outputTokens),
      pricePerMtok: null,
    };
  }

  const inputTokens = tokenCount(input.reported.inputTokens);
  const outputTokens = tokenCount(input.reported.outputTokens);
  const price = input.price;
  /* Needs both a price and token counts. */
  if (price && (inputTokens !== null || outputTokens !== null)) {
    const usd = ((inputTokens ?? 0) * price.input + (outputTokens ?? 0) * price.output) / PER_MTOK;
    return {
      tier: notional ? "notional" : "estimated",
      usd,
      inputTokens,
      outputTokens,
      // The rate is kept with the figure, because catalog prices change.
      pricePerMtok: { input: price.input, output: price.output },
    };
  }

  return null;
}

function tokenCount(value: number | undefined): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

/**
 * Used only to warn the planner about a low budget, never recorded as a
 * silent run's cost.
 */
export async function observedAverageRunCost(
  db: Pick<Db, "select">,
  swarm: { id: string },
): Promise<number> {
  const [averaged] = await db
    .select({ average: sql<string | null>`avg(${agentRuns.costUsd})` })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.swarmId, swarm.id),
        inArray(agentRuns.costTier, ["measured", "estimated"]),
        isNotNull(agentRuns.costUsd),
      ),
    );
  const average = averaged?.average === null || averaged?.average === undefined ? null : Number(averaged.average);
  if (average !== null && Number.isFinite(average) && average > 0) return average;
  return 0;
}

/**
 * The charge for a run that is ending, read from its own rows. Null when no
 * usable cost was reported.
 */
export async function chargeForRun(
  db: Pick<Db, "select">,
  runId: string,
  reported: ReportedUsage,
): Promise<RunCharge | null> {
  const [run] = await db
    .select({
      id: agentRuns.id,
      type: agentRuns.type,
      sharedAgentAuth: agentRuns.sharedAgentAuth,
      cli: agentProfiles.cli,
      model: agentProfiles.model,
    })
    .from(agentRuns)
    .innerJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!run) return null;

  /* A local model has no provider bill, and the price a tool prints for it is wrong. */
  if (routesToOllama(run.cli, run.model)) return null;

  const price = modelPrice(run.cli, run.model);
  const hasFigure = typeof reported.costUsd === "number" && Number.isFinite(reported.costUsd);
  if (run.type !== "swarm" && !hasFigure) return null;
  return resolveCharge({ reported, price, sharedAgentAuth: run.sharedAgentAuth });
}

/**
 * Adds a finished run's charge to its node and to the swarm. The swarm's
 * totals are the authority: planner and resolver turns belong to no node.
 * Called once per run, behind finishRun's compare and set.
 */
export async function applyRunCharge(
  db: Pick<Db, "update">,
  run: { swarmId: string | null; swarmTaskId: string | null },
  charge: RunCharge,
): Promise<void> {
  if (!run.swarmId || charge.usd <= 0) return;
  const amount = String(charge.usd);
  const now = new Date();
  /* One named column per tier, so an unknown tier cannot silently write nowhere. */
  await db
    .update(swarms)
    .set({
      ...(charge.tier === "measured" ? { spentMeasuredUsd: sql`${swarms.spentMeasuredUsd} + ${amount}` } : {}),
      ...(charge.tier === "estimated" ? { spentEstimatedUsd: sql`${swarms.spentEstimatedUsd} + ${amount}` } : {}),
      ...(charge.tier === "notional" ? { spentNotionalUsd: sql`${swarms.spentNotionalUsd} + ${amount}` } : {}),
      updatedAt: now,
    })
    .where(eq(swarms.id, run.swarmId));
  if (!run.swarmTaskId) return;
  await db
    .update(swarmTasks)
    .set({
      ...(charge.tier === "measured" ? { costMeasuredUsd: sql`${swarmTasks.costMeasuredUsd} + ${amount}` } : {}),
      ...(charge.tier === "estimated" ? { costEstimatedUsd: sql`${swarmTasks.costEstimatedUsd} + ${amount}` } : {}),
      ...(charge.tier === "notional" ? { costNotionalUsd: sql`${swarmTasks.costNotionalUsd} + ${amount}` } : {}),
      updatedAt: now,
    })
    .where(eq(swarmTasks.id, run.swarmTaskId));
}

export interface SwarmSpend {
  measured: number;
  estimated: number;
  assumed: number;
  notional: number;
}

export function spendOf(swarm: {
  spentMeasuredUsd: string | number;
  spentEstimatedUsd: string | number;
  spentAssumedUsd: string | number;
  spentNotionalUsd: string | number;
}): SwarmSpend {
  return {
    measured: Number(swarm.spentMeasuredUsd) || 0,
    estimated: Number(swarm.spentEstimatedUsd) || 0,
    assumed: Number(swarm.spentAssumedUsd) || 0,
    notional: Number(swarm.spentNotionalUsd) || 0,
  };
}

/** What the budget counts: measured and estimated spend only. */
export function enforcedSpend(spend: SwarmSpend): number {
  return spend.measured + spend.estimated;
}

/**
 * Whether the swarm has room for one more run. A run's cost is unknown until
 * it ends, so concurrent runs can pass the cap; no agent is killed for money.
 */
export function budgetRefusal(
  swarm: { budgetUsd: string | null; spentMeasuredUsd: string; spentEstimatedUsd: string; spentAssumedUsd: string; spentNotionalUsd: string },
): string | null {
  if (swarm.budgetUsd === null) return null;
  const cap = Number(swarm.budgetUsd);
  /* Zero is a real cap. An invalid or negative value fails closed. */
  if (!Number.isFinite(cap) || cap < 0) {
    return "This swarm has an invalid budget. Set a valid budget to let it carry on; what has landed is kept.";
  }
  const spent = enforcedSpend(spendOf(swarm));
  if (spent < cap) return null;
  const note = `This swarm has spent its ${money(cap)} budget (${money(spent)} so far).`;
  return `${note} Raise the budget to let it carry on; what has landed is kept.`;
}

/** Low means less than one average run is left. */
export function budgetIsLow(
  swarm: { budgetUsd: string | null; spentMeasuredUsd: string; spentEstimatedUsd: string; spentAssumedUsd: string; spentNotionalUsd: string },
  averageRunUsd: number,
): boolean {
  if (swarm.budgetUsd === null) return false;
  const cap = Number(swarm.budgetUsd);
  if (!Number.isFinite(cap) || cap <= 0) return false;
  const remaining = cap - enforcedSpend(spendOf(swarm));
  return remaining > 0 && remaining < Math.max(averageRunUsd, 0);
}

export function money(usd: number): string {
  return `$${usd.toFixed(2)}`;
}
