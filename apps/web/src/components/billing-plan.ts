import { useEffect, useState } from "react";

/**
 * The team's plan, from /api/billing. Without the cloud module the fetch 404s
 * and consumers render nothing. Nothing here knows a price.
 */
import type { PlanPricing, PlanOffer, PlanState } from "@bento/api-client";
export type { PlanPricing, PlanOffer, PlanState } from "@bento/api-client";

/** `absent` is an install without billing; null is loading or a failed fetch. */
export function useBillingPlan(reloadKey?: unknown): { plan: PlanState | null; absent: boolean } {
  const [plan, setPlan] = useState<PlanState | null>(null);
  const [absent, setAbsent] = useState(false);

  useEffect(() => {
    void fetch("/api/billing/plan", { credentials: "include" })
      .then(async (res) => {
        if (res.status === 404) return setAbsent(true);
        if (!res.ok) return;
        setAbsent(false);
        setPlan((await res.json()) as PlanState);
      })
      .catch(() => {
        // A dropped request says nothing about whether billing exists.
      });
  }, [reloadKey]);

  return { plan, absent };
}

/** Reads the server's answer; the cap is null on the allow policy, so not derived. */
export function outOfCompute(state: PlanState): boolean {
  return state.stopped !== null;
}

/** The allowance's reset date: each period runs from the team's own anniversary. */
export function resetsOn(state: PlanState): string {
  return new Date(state.agentHours.periodEnd).toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
  });
}

/** When this billing month began; the ranking counts hours since then. */
export function startedOn(periodStart: string): string {
  return new Date(periodStart).toLocaleDateString(undefined, {
    day: "numeric",
    month: "long",
  });
}

/** Whole hours when the tenth is zero, one decimal otherwise. */
export function formatHours(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/** "1 hour" or "12.4 hours", for a row that would otherwise say "1 hours". */
export function formatHoursPhrase(n: number): string {
  return `${formatHours(n)} ${Math.round(n * 10) / 10 === 1 ? "hour" : "hours"}`;
}

export type HoursUsage = {
  used: number;
  included: number;
  remaining: number;
  overage: number;
  /** 0 to 1, against the included allowance, never past full. */
  fillRatio: number;
};

/** The hours card's numbers. Remaining and overage are exclusive; fill caps at 1. */
export function hoursUsage(hours: PlanState["agentHours"]): HoursUsage {
  const included = Math.max(0, hours.included);
  const used = Math.max(0, hours.used);
  return {
    used,
    included,
    remaining: Math.max(0, included - used),
    overage: Math.max(0, used - included),
    fillRatio: included === 0 ? (used > 0 ? 1 : 0) : Math.min(1, used / included),
  };
}

/** Stopped, overage (paying past the pool), or warn at the email's three quarters. */
export function hoursMeterState(
  usage: HoursUsage,
  stopped: PlanState["stopped"],
): "stopped" | "over" | "warn" | undefined {
  if (stopped) return "stopped";
  if (usage.overage > 0) return "over";
  if (usage.fillRatio >= 0.75) return "warn";
  return undefined;
}

/** How many spenders the hours card shows before collapsing the rest. */
export const HOURS_PREVIEW = 5;

/** Matches shown for a title filter. The rest ask for a longer query. */
export const HOURS_MATCH_CAP = 20;

export type HoursEntry = { id: string; name: string; agentHours: number };

export type RankedHoursEntries = {
  ranked: HoursEntry[];
  preview: HoursEntry[];
  rest: HoursEntry[];
  restHours: number;
};

/** Spenders, heaviest first, cut to the preview. Zero-hour rows are dropped. */
export function rankHoursEntries(entries: HoursEntry[], preview = HOURS_PREVIEW): RankedHoursEntries {
  const ranked = [...entries]
    .filter((entry) => entry.agentHours > 0)
    .sort((a, b) => b.agentHours - a.agentHours || a.name.localeCompare(b.name));
  const rest = ranked.slice(preview);
  return {
    ranked,
    preview: ranked.slice(0, preview),
    rest,
    restHours: rest.reduce((sum, entry) => sum + entry.agentHours, 0),
  };
}

export function filterHoursEntries(ranked: HoursEntry[], query: string): HoursEntry[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return ranked;
  return ranked.filter((entry) => entry.name.toLowerCase().includes(needle));
}

export function hoursEntriesFromFeatures(
  features: { featureId: string; title: string; agentHours: number }[],
): HoursEntry[] {
  return features.map((entry) => ({
    id: entry.featureId,
    name: entry.title,
    agentHours: entry.agentHours,
  }));
}

/** A row's bar, 0 to 1, against the heaviest spender, not the included pool. */
export function hoursBarFill(hours: number, heaviest: number): number {
  if (heaviest <= 0 || hours <= 0) return 0;
  return Math.min(1, hours / heaviest);
}

/** Share of a whole, as people read a percentage. Null when there is nothing to say. */
export function formatHoursShare(part: number, whole: number): string | null {
  if (whole <= 0 || part <= 0) return null;
  const pct = Math.round((part / whole) * 100);
  if (pct < 1) return "<1%";
  return `${pct}%`;
}

/** The collapsed tail of the hours list: its count and hours in one sentence. */
export function hoursRestCopy(
  count: number,
  hours: number,
  used: number,
  noun: { singular: string; plural: string },
): string {
  const who = count === 1 ? `and 1 more ${noun.singular} used` : `and ${count} more ${noun.plural} used`;
  const body = `${who} ${formatHoursPhrase(hours)} this period`;
  const share = formatHoursShare(hours, used);
  return share ? `${body} (${share}).` : `${body}.`;
}

/** Whole dollars, because every price on the ladder is one. */
export function money(usd: number): string {
  return `$${usd % 1 === 0 ? usd.toFixed(0) : usd.toFixed(2)}`;
}

/** The note under the checkout overage choice; each describes its own option. */
export function overageCheckoutNote(policy: "stop" | "allow" | null, monthlyTotalUsd: number | null): string {
  if (policy === "stop") {
    return "New agents will not start once the included hours are used. You can change this later under Billing.";
  }
  if (policy === "allow" && monthlyTotalUsd !== null) {
    return `Overage is capped at ${money(monthlyTotalUsd)}, so your bill cannot more than double. Change or remove that under Billing.`;
  }
  return "You can change this later under Billing.";
}

/** Plan highlights, minus claims the product does not keep (agent caps, extras). */
export function displayHighlights(highlights: string[]): string[] {
  const out: string[] = [];
  for (const raw of highlights) {
    const line = raw.replace(/,\s*negotiable\b/gi, "").trim();
    if (!line) continue;
    if (/agents? running at (a time|once)\b/i.test(line)) continue;
    if (/^30[ -]day transcript history$/i.test(line)) continue;
    if (/^custom sandbox images$/i.test(line)) continue;
    if (/uptime commitment/i.test(line) || /\ba DPA\b/i.test(line)) continue;
    if (/^unlimited members\b/i.test(line)) {
      out.push("Billed per seat");
      continue;
    }
    out.push(line);
  }
  return out;
}

/** The per-user figure on a paid plan, or null when there is no rate. */
export function seatRate(pricing: PlanPricing): string | null {
  if (pricing.perSeatUsd === null || pricing.perSeatUsd === 0) return null;
  const amount = `${money(pricing.perSeatUsd)} a month`;
  return pricing.fromPrice ? `From ${amount}` : amount;
}

export type MonthlyTotalParts = {
  /** "$58 a month", or Free. */
  amount: string;
  /** Who that number is for. Null on Free, where seats are not the bill. */
  seats: string | null;
};

/** A plan's price as amount and seats. The seat minimum is named when it decides. */
export function monthlyTotalParts(offer: PlanOffer, held: number): MonthlyTotalParts | null {
  if (offer.monthlyTotalUsd === null) return null;
  if (offer.monthlyTotalUsd === 0) return { amount: "Free", seats: null };
  const seats = `${offer.billableSeats} ${offer.billableSeats === 1 ? "seat" : "seats"}`;
  return {
    amount: `${money(offer.monthlyTotalUsd)} a month`,
    seats: offer.billableSeats > held ? `${seats} minimum, this team has ${held}` : seats,
  };
}

/** What one more or fewer seat does to the bill, said before the click, or null. */
export function seatChangeNote(state: PlanState, direction: 1 | -1): string | null {
  const offer = state.catalog.find((entry) => entry.plan === state.plan);
  const perSeat = offer?.pricing.perSeatUsd ?? null;
  if (!offer || !state.seats.billed || perSeat === null || perSeat === 0) return null;

  const minimum = offer.pricing.minimumSeats;
  const before = Math.max(state.seats.held, minimum);
  const after = Math.max(state.seats.held + direction, minimum);
  if (after === before) {
    return `This team pays for ${before} seats, the minimum on ${offer.name}, so the bill does not change.`;
  }
  const verb = direction === 1 ? "goes from" : "drops from";
  return `The bill ${verb} ${money(before * perSeat)} to ${money(after * perSeat)} a month, prorated from today.`;
}
