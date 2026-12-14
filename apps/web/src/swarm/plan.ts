import type { SwarmFlag } from "../beta.js";
import { useBillingPlan, type PlanState } from "../components/billing-plan.js";
import { estimateLine } from "./money.js";
import type { SwarmSpend } from "./types.js";

/**
 * Whether this install offers swarms. Local and hosted differ only in what
 * the plan says, never in screens.
 */

export type BentoMode = "local" | "multi";

export interface SwarmAccess {
  plan: "loading" | "included" | "excluded";
  canUpgrade: boolean;
}

/** Where the prompt sends somebody. The same deep link billing emails use. */
export const BILLING_HREF = "/settings?tab=billing";

/**
 * Local mode and installs with no billing module gate nothing. A plan that
 * predates swarms is absent, not "no".
 */
export function swarmAccess(input: {
  mode: BentoMode;
  plan: PlanState | null;
  absent: boolean;
}): SwarmAccess {
  const open: SwarmAccess = { plan: "included", canUpgrade: false };
  if (input.mode === "local") return open;
  if (input.absent) return open;
  if (!input.plan) return { plan: "loading", canUpgrade: false };
  if (input.plan.swarms === undefined || input.plan.swarms.included) return open;
  return { plan: "excluded", canUpgrade: input.plan.canManageBilling };
}

/**
 * Subscription first, then the hosted waitlist. An unreadable flag is never
 * read as allowed.
 */
export type SwarmGate = "loading" | "open" | "subscribe" | "waitlist" | "unavailable";

export function swarmGate(access: SwarmAccess, flag: SwarmFlag | null): SwarmGate {
  if (access.plan === "loading") return "loading";
  if (access.plan === "excluded") return "subscribe";
  if (flag === null) return "loading";
  return flag;
}

/**
 * Where local mode differs: no plan footer, no agent hours line, no out of
 * compute banner.
 */
export interface ModeSurfaces {
  planFooter: boolean;
  agentHoursLine: boolean;
  outOfComputeBanner: boolean;
  dollarEstimate: boolean;
  /**
   * Two on a local install (each is a build on the person's machine), four
   * hosted. Matches the server's default.
   */
  defaultSwarmWorkers: number;
}

export function modeSurfaces(mode: BentoMode): ModeSurfaces {
  return {
    planFooter: mode === "multi",
    agentHoursLine: mode === "multi",
    outOfComputeBanner: mode === "multi",
    dollarEstimate: true,
    defaultSwarmWorkers: mode === "multi" ? 4 : 2,
  };
}

export function useSwarmPlan(mode: BentoMode): {
  access: SwarmAccess;
  surfaces: ModeSurfaces;
  plan: PlanState | null;
} {
  const { plan, absent } = useBillingPlan();
  return { access: swarmAccess({ mode, plan, absent }), surfaces: modeSurfaces(mode), plan };
}

/**
 * Hosted gets the estimate, agent hours line and plan footer. Local mode gets
 * the estimate alone.
 */
export interface CreationNote {
  id: "estimate" | "agent-hours" | "plan-footer";
  text: string;
  emphasis: boolean;
}

export function creationNotes(
  surfaces: ModeSurfaces,
  estimate: SwarmSpend,
  leaves: number,
): CreationNote[] {
  const notes: CreationNote[] = [];
  if (surfaces.dollarEstimate) {
    notes.push({ id: "estimate", text: estimateLine(estimate, leaves), emphasis: true });
  }
  if (surfaces.agentHoursLine) {
    notes.push({
      id: "agent-hours",
      text: "Sandbox time counts against this team's agent hours, the same as a card's run.",
      emphasis: false,
    });
  }
  if (surfaces.planFooter) {
    notes.push({
      id: "plan-footer",
      text: "Spend and hours land on this team's plan. See Settings, Billing for what is left this period.",
      emphasis: false,
    });
  }
  return notes;
}
