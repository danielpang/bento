import { capUse, cappedUsd, formatUsd, spendParts, tierLabel } from "../swarm/money.js";
import { SPEND_TIERS } from "../swarm/layout.js";
import type { SpendTier, SwarmSpend, SwarmTask } from "../swarm/types.js";

/**
 * What this swarm is costing, by role and by how well each figure is known.
 * Reported prices, token priced estimates and subscription list prices are
 * never added into one total. Silent runs have no dollar amount.
 */

const ROLES = ["planner", "worker", "resolver"] as const;
export type SpendRole = (typeof ROLES)[number];

export interface RoleSpend {
  role: SpendRole;
  spend: SwarmSpend;
}

/**
 * What each role cost. A leaf's charges are its worker's; what the swarm's
 * totals hold beyond the nodes is the planner's and resolvers', and goes to
 * the planner, because nothing on the wire tells them apart. A resolver's own
 * charge lands on the leaf it resolved.
 */
export function spendByRole(total: SwarmSpend, tasks: SwarmTask[]): RoleSpend[] {
  const worker = tasks.reduce<SwarmSpend>(
    (sum, task) => ({
      measuredUsd: sum.measuredUsd + task.cost.measuredUsd,
      estimatedUsd: sum.estimatedUsd + task.cost.estimatedUsd,
      assumedUsd: sum.assumedUsd + task.cost.assumedUsd,
      notionalUsd: sum.notionalUsd + task.cost.notionalUsd,
    }),
    { measuredUsd: 0, estimatedUsd: 0, assumedUsd: 0, notionalUsd: 0 },
  );
  const planner: SwarmSpend = {
    measuredUsd: Math.max(0, total.measuredUsd - worker.measuredUsd),
    estimatedUsd: Math.max(0, total.estimatedUsd - worker.estimatedUsd),
    assumedUsd: Math.max(0, total.assumedUsd - worker.assumedUsd),
    notionalUsd: Math.max(0, total.notionalUsd - worker.notionalUsd),
  };
  return [
    { role: "planner", spend: planner },
    { role: "worker", spend: worker },
  ];
}

function roleWords(role: SpendRole): string {
  if (role === "planner") return "Planning";
  if (role === "worker") return "Working the tasks";
  return "Resolving conflicts";
}

/** The widest tier figure, so every bar is drawn to one scale. */
function widest(rows: RoleSpend[]): number {
  let most = 0;
  for (const row of rows) {
    for (const tier of SPEND_TIERS) {
      const usd = tierOf(row.spend, tier);
      if (usd > most) most = usd;
    }
  }
  return most;
}

function tierOf(spend: SwarmSpend, tier: SpendTier): number {
  if (tier === "measured") return spend.measuredUsd;
  if (tier === "estimated") return spend.estimatedUsd;
  if (tier === "assumed") return spend.assumedUsd;
  return spend.notionalUsd;
}

/** Cumulative spend over the finished nodes, in the order they finished. */
export function spendOverTime(tasks: SwarmTask[]): number[] {
  const finished = tasks
    .filter((task) => task.endedAt !== null && task.nodeType === "leaf")
    .sort((a, b) => String(a.endedAt).localeCompare(String(b.endedAt)));
  const points: number[] = [];
  let running = 0;
  for (const task of finished) {
    /*
     * Only what the cap counts: reported prices and estimates from reported
     * tokens. Subscription list price and legacy synthetic cost are excluded.
     */
    running += cappedUsd(task.cost);
    points.push(running);
  }
  return points;
}

export function SwarmCostPanel({
  spend,
  tasks,
  budgetUsd,
}: {
  spend: SwarmSpend;
  tasks: SwarmTask[];
  budgetUsd: number | null;
}) {
  const rows = spendByRole(spend, tasks);
  const scale = widest(rows);
  const cap = capUse(spend, budgetUsd);
  const points = spendOverTime(tasks);

  return (
    <section className="swarm-costs" aria-label="Spend">
      <header className="swarm-costs-head">
        <span className="label">Spend by role</span>
        <span className="muted">{cap.capLine}</span>
      </header>

      <ul className="swarm-cost-roles">
        {rows.map((row) => (
          <li key={row.role}>
            <span className="swarm-cost-role">{roleWords(row.role)}</span>
            <ul className="swarm-cost-bars">
              {SPEND_TIERS.map((tier) => {
                const usd = tierOf(row.spend, tier);
                return (
                  <li key={tier} title={`${formatUsd(usd)} ${tierLabel(tier)}`}>
                    <span className="swarm-cost-bar">
                      <span
                        className="swarm-cost-fill"
                        data-tier={tier}
                        style={{ width: scale > 0 ? `${(usd / scale) * 100}%` : "0%" }}
                      />
                    </span>
                    <span className="swarm-tier-label">{tierLabel(tier)}</span>
                    <span className="swarm-tier-value spend-figure">{formatUsd(usd)}</span>
                  </li>
                );
              })}
            </ul>
          </li>
        ))}
      </ul>

      {points.length > 1 && <SpendSparkline points={points} />}

      {/* A swarm spending a subscription has no marginal charge, so its cap
          warns instead of stopping it. */}
      {cap.notional && (
        <p className="swarm-cost-note" role="note">
          Some of these runs used your own signed in agent, so their cost is a list price your
          subscription has already paid. It is shown as notional and does not count against the
          budget, which warns rather than stopping this swarm.
        </p>
      )}
    </section>
  );
}

export function SpendSparkline({ points }: { points: number[] }) {
  const width = 220;
  const height = 28;
  const most = Math.max(...points, 0.0001);
  const step = points.length > 1 ? width / (points.length - 1) : width;
  const path = points
    .map((point, index) => `${index === 0 ? "M" : "L"}${(index * step).toFixed(1)} ${(height - (point / most) * height).toFixed(1)}`)
    .join(" ");
  return (
    <svg
      className="swarm-sparkline"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      role="img"
      // The label names which figure it reads out: the spend the budget
      // counts.
      aria-label={`Spend the budget counts, over time, ending at ${formatUsd(points[points.length - 1] ?? 0)}`}
    >
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
    </svg>
  );
}

export function SwarmSpendLine({ spend }: { spend: SwarmSpend }) {
  return (
    <ul className="swarm-tiers swarm-tiers-inline">
      {spendParts(spend).map((part) => (
        <li key={part.tier} title={part.note}>
          <span className="swarm-tier-value spend-figure">{formatUsd(part.usd)}</span>
          <span className="swarm-tier-label">{part.label}</span>
        </li>
      ))}
    </ul>
  );
}
