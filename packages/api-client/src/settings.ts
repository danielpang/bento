export interface PlanPricing {
  /** Dollars per seat per month. Null when the plan is a conversation. */
  perSeatUsd: number | null;
  /** Whether that number is a floor rather than the price. */
  fromPrice: boolean;
  minimumSeats: number;
  includedAgentHours: number;
  overageUsdPerAgentHour: number | null;
  summary: string;
  highlights: string[];
}

export interface PlanOffer {
  plan: string;
  name: string;
  pricing: PlanPricing;
  limits: { members: number | null };
  billableSeats: number;
  monthlyTotalUsd: number | null;
}

export interface PlanState {
  plan: string;
  planName: string;
  status: string | null;
  limits: { members: number | null };
  usage: { members: number };
  /**
   * `cap` is where agents stop, null for a team paying overage. The period
   * runs from the organization's anniversary, not the calendar month.
   */
  agentHours: { used: number; included: number; cap: number | null; periodStart: string; periodEnd: string };
  /** Which wall is refusing new runs, computed from the gate's own refusals. */
  stopped: "ceiling" | "pool" | null;
  /** `changeable` is false on Free, which has no subscription for an overage. */
  overage: {
    policy: "stop" | "allow";
    changeable: boolean;
    usdPerAgentHour: number | null;
    ceilingUsd: number | null;
    spentUsd: number;
  };
  /**
   * Null user means a run nobody started. The name is as recorded when the
   * run finished, so it matches the invoice.
   */
  usageByMember: { userId: string | null; name: string | null; agentHours: number }[];
  /**
   * Per card usage this billing month. When absent, the console rolls it up
   * from runs since periodStart.
   */
  usageByFeature?: { featureId: string; title: string; agentHours: number }[];
  /**
   * Sent by the billing module. Absent, the console falls back to the
   * server's own gate.
   */
  swarms?: { included: boolean };
  seats: { held: number; billable: number; monthlyTotalUsd: number | null; billed: boolean };
  catalog: PlanOffer[];
  activity?: {
    activity: string;
    fromPlan: string | null;
    toPlan: string | null;
    amountTotal: number | null;
    currency: string | null;
    occurredAt: string;
  }[];
  canManageBilling: boolean;
  upgradable: boolean;
  manageable: boolean;
  salesConfigured: boolean;
}

export interface AccountUser {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
}
export interface AccountSession {
  user: AccountUser;
  session: { id: string; activeOrganizationId?: string | null };
}
export interface Organization {
  id: string;
  name: string;
  slug: string;
}
export interface OrganizationMember {
  id: string;
  userId: string;
  role: string;
  user: AccountUser;
}
export interface OrganizationInvitation {
  id: string;
  email: string;
  role: string;
  status: string;
  expiresAt: string;
  organizationId: string;
  organizationName?: string;
}
export interface OrganizationDetails extends Organization {
  members: OrganizationMember[];
  invitations: OrganizationInvitation[];
}
export interface TeamPolicy {
  restrictNetwork: boolean;
  /** Sites a locked team's agents may reach besides what Bento allows itself, team MCP endpoints included. */
  allowedHosts: string[];
  /** Whether this deployment honors allowedHosts (it locks through Modal). */
  customHosts: boolean;
  canEdit: boolean;
  supported: boolean;
}
