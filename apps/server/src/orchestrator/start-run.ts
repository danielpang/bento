import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { agentAccounts, agentProfiles, agentRuns, repositories, swarmLandings, type Db } from "@bento/db";
import type { Analytics } from "../analytics.js";
import type { Entitlements } from "../context.js";
import { personalEndpointRedirected, personalProvider } from "../agent-accounts/store.js";
import { pinPersonalCredentials } from "../agent-accounts/credentials.js";
import { budgetRefusal } from "./swarm/ledger.js";
import { plannerSessionToCarry } from "./swarm/planner-session.js";
import { moveRefusal } from "../handoff/lock.js";

type AgentRun = typeof agentRuns.$inferSelect;
type PipelineNewRun = typeof agentRuns.$inferInsert & {
  type: "pipeline";
  featureId: string;
  stageId: string;
};

export type SwarmRunRole = "planner" | "subplanner" | "worker" | "resolver" | "judge";

type SwarmNewRun = typeof agentRuns.$inferInsert & {
  type: "swarm";
  swarmId: string;
  role: SwarmRunRole;
};

export type NewRun = PipelineNewRun | SwarmNewRun;

/** A run that was not started because the plan has nothing left. */
export interface OutOfCompute {
  outOfCompute: string;
  /**
   * Which ceiling said no: "plan" is the team's compute allowance, "budget"
   * the swarm's own dollar cap. Absent on the card board, which has only the
   * plan.
   */
  cap?: "plan" | "budget";
}

/**
 * A swarm already running as many workers as it is allowed. Unlike "busy",
 * which is about one leaf, this stops a caller walking the ready leaves.
 */
export const SWARM_FULL = "swarm-full";

export const ACTIVE_RUN_STATUSES = ["queued", "starting", "running"] as const;

export const CARD_BUSY = "an agent is already working this card; wait for it to finish or cancel it first";

/**
 * Said by every start route when the project has no repository. No run is
 * created, and one already queued is cancelled rather than failed.
 */
export const NO_REPOSITORIES =
  "This project has no repositories, so agents cannot run. Open Repositories in the top bar and add one.";

export async function projectHasRepositories(db: Db, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(eq(repositories.projectId, projectId))
    .limit(1);
  return row !== undefined;
}

/** CARD_BUSY for a delete, where "wait for it to finish" is the wrong advice. */
export const CARD_BUSY_DELETE = "An agent is working this card. Stop it first, then delete.";
export const CARD_BUSY_ARCHIVE = "An agent is working this session. Stop it first, then archive.";

/**
 * Inserts a run only when the feature has no run queued or working. The
 * feature row is locked first, so concurrent starts serialize and the loser
 * gets "busy"; a delete takes the same lock, so a start racing one answers
 * "gone". The plan's compute allowance is checked here too.
 */
export async function startRunIfIdle(
  db: Db,
  values: PipelineNewRun,
  entitlements?: Entitlements,
  analytics?: Analytics,
  defer?: (task: () => void) => void,
  mode?: "local" | "multi",
): Promise<AgentRun | "busy" | "gone" | OutOfCompute>;
export async function startRunIfIdle(
  db: Db,
  values: NewRun,
  entitlements?: Entitlements,
  analytics?: Analytics,
  defer?: (task: () => void) => void,
  mode?: "local" | "multi",
): Promise<AgentRun | "busy" | "gone" | typeof SWARM_FULL | OutOfCompute>;
export async function startRunIfIdle(
  db: Db,
  values: NewRun,
  entitlements?: Entitlements,
  analytics?: Analytics,
  /**
   * Runs the "agent run started" capture after the caller's transaction
   * commits. Routes pass their deferAfterCommit, because the transaction
   * below is only a savepoint inside the request's tenant transaction.
   * Orchestrator callers omit it.
   */
  defer?: (task: () => void) => void,
  // Explicit local mode is required before consulting host endpoint variables.
  mode?: "local" | "multi",
): Promise<AgentRun | "busy" | "gone" | typeof SWARM_FULL | OutOfCompute> {
  const result = await db.transaction(async (tx) =>
    values.type === "swarm" ? insertSwarmRun(tx, values, entitlements) : insertPipelineRun(tx, values, entitlements, mode ?? "multi"),
  );

  if (result !== "busy" && result !== "gone" && result !== SWARM_FULL && !("outOfCompute" in result)) {
    // RETURNING reads the row after the insert trigger set organization_id.
    const capture = () =>
      analytics?.capture({
        event: "agent run started",
        userId: result.startedBy ?? null,
        organizationId: result.organizationId,
        properties: {
          run_id: result.id,
          type: result.type,
          role: result.role,
          feature_id: result.featureId,
          stage_id: result.stageId,
          swarm_id: result.swarmId,
          swarm_task_id: result.swarmTaskId,
          executor: result.executor,
          resumed: Boolean(values.cliSessionId),
        },
      });
    if (defer) defer(capture);
    else capture();
  }
  return result;
}

type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function insertPipelineRun(
  tx: Tx,
  values: PipelineNewRun,
  entitlements: Entitlements | undefined,
  mode: "local" | "multi",
): Promise<AgentRun | "busy" | "gone" | OutOfCompute> {
  /**
   * organization_id is derived by an insert trigger from the feature, so the
   * locked row is the only place to read it before the insert.
   */
  const locked = await tx.execute(
    sql`select organization_id, moving_since, moved_to from features where id = ${values.featureId} for update`,
  );
  if (locked.rows.length === 0) return "gone" as const;
  const card = locked.rows[0] as { organization_id: string | null; moving_since: Date | string | null; moved_to: string | null };
  // A card that moved, or is moving, to another machine starts nothing here.
  if (moveRefusal({ movingSince: card.moving_since, movedTo: card.moved_to })) return "gone" as const;
  const organizationId = card.organization_id ?? null;

  const [active] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, values.featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  // Busy first: it is the more specific answer.
  if (active) return "busy" as const;

  if (entitlements?.canStartRun && organizationId) {
    const refusal = await entitlements.canStartRun(organizationId, values.featureId);
    if (refusal) return { outOfCompute: refusal.reason };
  }

  let personalCredentialIds = values.personalCredentialIds ?? {};
  if (values.personalCredentialIds === undefined && values.startedBy && (values.executor ?? "server") === "server" && (values.role ?? "stage") === "stage") {
    const [profile] = await tx.select().from(agentProfiles).where(eq(agentProfiles.id, values.agentProfileId));
    if (profile) personalCredentialIds = await pinPersonalCredentials(tx, values.startedBy, organizationId, profile.cli, profile.model);
  }

  // Only a person's explicit stage run can use their subscription. A retry
  // keeps the original binding, including an explicit null.
  let personalAccountId: string | null = values.personalAccountId ?? null;
  if (values.personalAccountId === undefined && values.startedBy && (values.executor ?? "server") === "server" && (values.role ?? "stage") === "stage") {
    const [profile] = await tx.select().from(agentProfiles).where(eq(agentProfiles.id, values.agentProfileId));
    const provider = profile && personalProvider(profile.cli, profile.model);
    if (provider) {
      const redirect = await personalEndpointRedirected(tx, organizationId, provider, mode, personalCredentialIds);
      const [account] = await tx.select({ id: agentAccounts.id }).from(agentAccounts)
        .where(and(eq(agentAccounts.userId, values.startedBy), eq(agentAccounts.provider, provider)));
      personalAccountId = redirect ? null : account?.id ?? null;
    }
  }
  if (personalAccountId) personalCredentialIds = {};
  const [run] = await tx.insert(agentRuns).values({ ...values, personalAccountId, personalCredentialIds }).returning();
  if (!run) throw new Error("run insert returned no row");
  return run;
}

/**
 * The same door for a swarm, decided under the swarm row's lock, which a
 * delete also takes. Each role has its own concurrency rule.
 */
async function insertSwarmRun(
  tx: Tx,
  values: SwarmNewRun,
  entitlements?: Entitlements,
): Promise<AgentRun | "busy" | "gone" | typeof SWARM_FULL | OutOfCompute> {
  // A caller bug: a worker or sub planner needs the leaf it works.
  if ((values.role === "worker" || values.role === "subplanner") && !values.swarmTaskId) {
    throw new Error(`a swarm ${values.role} run must name its task`);
  }

  /*
   * The ceilings come off the locked row, so two racing spawns cannot both
   * read the spend from before either started.
   */
  const locked = await tx.execute(
    sql`select organization_id, max_workers, budget_usd,
               spent_measured_usd, spent_estimated_usd, spent_assumed_usd, spent_notional_usd
          from swarms where id = ${values.swarmId} for update`,
  );
  if (locked.rows.length === 0) return "gone" as const;
  const swarm = locked.rows[0] as {
    organization_id: string | null;
    max_workers: number;
    budget_usd: string | null;
    spent_measured_usd: string;
    spent_estimated_usd: string;
    spent_assumed_usd: string;
    spent_notional_usd: string;
  };
  const organizationId = swarm.organization_id ?? null;

  const anyActive = async (where: ReturnType<typeof and>): Promise<boolean> => {
    const [row] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(inArray(agentRuns.status, ACTIVE_RUN_STATUSES), eq(agentRuns.swarmId, values.swarmId), where))
      .limit(1);
    return Boolean(row);
  };

  /*
   * One agent per task, whatever its role. The partial unique index on
   * agent_runs (swarm_task_id) is the backstop.
   */
  if (values.swarmTaskId && (await anyActive(eq(agentRuns.swarmTaskId, values.swarmTaskId)))) {
    return "busy" as const;
  }

  if (values.role === "planner") {
    // One planner per swarm.
    if (await anyActive(eq(agentRuns.role, "planner"))) return "busy" as const;
  } else if (values.role === "subplanner") {
  } else if (values.role === "worker") {
    // Counted under the lock, so two spawns cannot both see room.
    const [counted] = await tx
      .select({ workers: sql<number>`count(*)::int` })
      .from(agentRuns)
      .where(
        and(
          inArray(agentRuns.status, ACTIVE_RUN_STATUSES),
          eq(agentRuns.swarmId, values.swarmId),
          eq(agentRuns.role, "worker"),
        ),
      );
    // The swarm's answer, not this leaf's.
    if ((counted?.workers ?? 0) >= swarm.max_workers) return SWARM_FULL;
  } else if (values.role === "resolver") {
    // One resolver at a time: the merge queue lands one branch at a time.
    if (await anyActive(eq(agentRuns.role, "resolver"))) return "busy" as const;
    const [conflicted] = await tx
      .select({ id: swarmLandings.id })
      .from(swarmLandings)
      .where(and(eq(swarmLandings.swarmId, values.swarmId), eq(swarmLandings.status, "conflicted")))
      .limit(1);
    if (!conflicted) return "busy" as const;
  } else {
    // A swarm's judge is one per swarm; a leaf's was answered by the task
    // check.
    if (!values.swarmTaskId && (await anyActive(and(eq(agentRuns.role, "judge"), isNull(agentRuns.swarmTaskId))))) {
      return "busy" as const;
    }
  }

  const refused = await computeRefusalFor(swarm, entitlements);
  if (refused) return refused;

  /*
   * A planner run continues the previous planner run's session, whichever
   * door starts it.
   */
  const cliSessionId =
    values.role === "planner" && !values.cliSessionId
      ? await plannerSessionToCarry(tx, { swarmId: values.swarmId, agentProfileId: values.agentProfileId })
      : (values.cliSessionId ?? null);
  const [run] = await tx.insert(agentRuns).values({ ...values, cliSessionId }).returning();
  if (!run) throw new Error("run insert returned no row");
  return run;
}

interface SwarmCeilings {
  organization_id: string | null;
  budget_usd: string | null;
  spent_measured_usd: string;
  spent_estimated_usd: string;
  spent_assumed_usd: string;
  spent_notional_usd: string;
}

/**
 * Whether the swarm may take another agent turn: the plan's hours, then the
 * swarm's budget. Null when it may. A wake written into a held planner must
 * ask this too.
 */
async function computeRefusalFor(swarm: SwarmCeilings, entitlements?: Entitlements): Promise<OutOfCompute | null> {
  const organizationId = swarm.organization_id ?? null;
  // The organization comes off the locked row, never the caller.
  if (entitlements?.canStartRun && organizationId) {
    const refusal = await entitlements.canStartRun(organizationId);
    if (refusal) return { outOfCompute: refusal.reason, cap: "plan" };
  }

  /**
   * The plan is asked first, so a team out of hours is told that. Notional
   * spend is not counted (see the ledger). The budget caps starting, never
   * running: no agent is killed for money.
   */
  const budget = budgetRefusal(
    {
      budgetUsd: swarm.budget_usd,
      spentMeasuredUsd: swarm.spent_measured_usd,
      spentEstimatedUsd: swarm.spent_estimated_usd,
      spentAssumedUsd: swarm.spent_assumed_usd,
      spentNotionalUsd: swarm.spent_notional_usd,
    },
  );
  if (budget) return { outOfCompute: budget, cap: "budget" };
  return null;
}

/** The same check by swarm id, with its row locked. Null for a swarm that is gone. */
export async function swarmComputeRefusal(
  tx: Pick<Db, "execute">,
  swarmId: string,
  entitlements?: Entitlements,
): Promise<OutOfCompute | null> {
  const locked = await tx.execute(
    sql`select organization_id, budget_usd,
               spent_measured_usd, spent_estimated_usd, spent_assumed_usd, spent_notional_usd
          from swarms where id = ${swarmId} for update`,
  );
  const swarm = locked.rows[0] as SwarmCeilings | undefined;
  if (!swarm) return null;
  return computeRefusalFor(swarm, entitlements);
}
