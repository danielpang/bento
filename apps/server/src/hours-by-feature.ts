/**
 * Wall-clock hours a run spent inside a billing period (the organization's
 * billing start to the next anniversary). Only the overlap with the period
 * counts.
 */
export function runHoursInPeriod(
  startedAt: Date | null,
  endedAt: Date | null,
  periodStart: Date,
  periodEnd: Date,
  now = new Date(),
): number {
  if (!startedAt) return 0;
  const end = endedAt ?? now;
  const overlapStart = Math.max(startedAt.getTime(), periodStart.getTime());
  const overlapEnd = Math.min(end.getTime(), periodEnd.getTime());
  if (overlapEnd <= overlapStart) return 0;
  return (overlapEnd - overlapStart) / 3_600_000;
}

export type RunSlice = {
  featureId: string;
  title: string;
  startedAt: Date | null;
  endedAt: Date | null;
  billable?: boolean;
};

/**
 * Hours by card for a billing period, summed over every run. Cards with no
 * hours in the window are omitted.
 */
export function hoursByFeature(
  runs: RunSlice[],
  periodStart: Date,
  periodEnd: Date,
  now = new Date(),
): { featureId: string; title: string; agentHours: number }[] {
  const totals = new Map<string, { title: string; hours: number }>();
  for (const run of runs) {
    if (run.billable === false) continue;
    const hours = runHoursInPeriod(run.startedAt, run.endedAt, periodStart, periodEnd, now);
    if (hours <= 0) continue;
    const current = totals.get(run.featureId);
    if (current) current.hours += hours;
    else totals.set(run.featureId, { title: run.title, hours });
  }
  return [...totals.entries()].map(([featureId, row]) => ({
    featureId,
    title: row.title,
    agentHours: row.hours,
  }));
}
