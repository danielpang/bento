import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { agentAccounts, agentProfiles, agentRuns, repositories, swarmLandings, type Db } from "@bento/db";
import type { Analytics } from "../analytics.js";
import type { Entitlements } from "../context.js";
import { personalEndpointRedirected, personalProvider } from "../agent-accounts/store.js";
import { pinPersonalCredentials } from "../agent-accounts/credentials.js";
import { budgetRefusal } from "./swarm/ledger.js";
import { plannerSessionToCarry } from "./swarm/planner-session.js";

type AgentRun = typeof agentRuns.$inferSelect;
/**
 * agent_runs carries both boards now. A card's run says so in the type:
 * the board is stated rather than inferred from which ids happen to be
 * filled in, and the card and stage it needs are required rather than
 * nullable columns every line below would have to re-check.
 */
type PipelineNewRun = typeof agentRuns.$inferInsert & {
  type: "pipeline";
  featureId: string;
  stageId: string;
};

/** The roles a swarm run can hold. A stage role belongs to the other board. */
export type SwarmRunRole = "planner" | "subplanner" | "worker" | "resolver" | "judge";

/**
 * A swarm's run: a swarm, a role, and for everything below the planner
 * the task it acts on. Same shape rule as the card's, read off the
 * columns the check constraints already hold.
 */
type SwarmNewRun = typeof agentRuns.$inferInsert & {
  type: "swarm";
  swarmId: string;
  role: SwarmRunRole;
};

/**
 * One door, two boards. The discriminator is the row's own statement
 * about which board it belongs to, so a caller cannot reach the wrong
 * concurrency rule by filling in the wrong ids.
 */
export type NewRun = PipelineNewRun | SwarmNewRun;

/**
 * A run that was not started because the plan has nothing left.
 *
 * An object rather than another string sentinel, so the reason can
 * travel with it: what a team has run out of, and what they can do
 * about it, is the whole content of the answer.
 */
export interface OutOfCompute {
  outOfCompute: string;
  /**
   * Which ceiling said no.
   *
   * "plan" is the team's compute allowance, which comes back when the
   * period rolls over or somebody allows overage; "budget" is the
   * swarm's own dollar cap, which only a person raises. They read the
   * same to a caller that just wants to stop, and they are two
   * different sentences and two different next steps to the person
   * looking at the board, so the tree is told which one it was.
   *
   * Absent on the card board, which has only the plan.
   */
  cap?: "plan" | "budget";
}

/**
 * A swarm already running as many workers as it was allowed.
 *
 * Its own answer rather than a second meaning for "busy", because the
 * two say opposite things to a caller walking a list of ready leaves:
 * busy is about this leaf and says nothing about the next one, while
 * this is about the swarm and stops the walk. They were one word once,
 * and a single leaf that already had an agent on it then held up every
 * other ready leaf until the next tick.
 */
export const SWARM_FULL = "swarm-full";

/** A run in one of these states is still working (or about to). */
export const ACTIVE_RUN_STATUSES = ["queued", "starting", "running"] as const;

/** What every door tells the user when a card is already being worked. */
export const CARD_BUSY = "an agent is already working this card; wait for it to finish or cancel it first";

/**
 * What a person sees when a run is asked for and the project has
 * nowhere for an agent to work.
 *
 * Said by every start route. The console shows the same sentence
 * beside a button that opens Repositories. A run is not created, and
 * one that was already queued is cancelled rather than failed: a
 * failure reads as the agent having run.
 */
export const NO_REPOSITORIES =
  "This project has no repositories, so agents cannot run. Open Repositories in the top bar and add one.";

/** Whether the project has a checkout an agent can be given. */
export async function projectHasRepositories(db: Db, projectId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: repositories.id })
    .from(repositories)
    .where(eq(repositories.projectId, projectId))
    .limit(1);
  return row !== undefined;
}

/**
 * The same condition, said to somebody deleting the card. CARD_BUSY
 * offers "wait for it to finish", which is advice about starting a
 * second run: waiting does not delete a card.
 */
export const CARD_BUSY_DELETE = "An agent is working this card. Stop it first, then delete.";

/**
 * Inserts a run only when the feature has no run queued or working.
 *
 * One card, one agent: a double click on Start, a drag during a run, or
 * two tabs racing each other would otherwise stack sandboxes on the same
 * branch. The feature row is locked first so concurrent starts
 * serialize; the loser sees the winner's run and gets "busy" instead of
 * a second run.
 *
 * It is also where the plan's compute allowance is checked, for the
 * same reason every door already comes through here: a check that
 * lives at the doors instead gets forgotten at the next one somebody
 * adds. A deployment without entitlements has no allowance and this
 * costs it one skipped branch.
 *
 * The lock is also what a delete takes, so a start racing a delete
 * waits for it and then finds no row. "gone" rather than an insert that
 * dies on its foreign key: every caller has something better to say
 * about a card that is not there than a 500.
 *
 * Two overloads rather than one signature: only a swarm's worker can
 * be refused because the swarm is full, so a card's caller is never
 * handed an answer its own board cannot produce.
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
   * Runs the "agent run started" capture once the caller's surrounding
   * transaction has committed. The HTTP routes pass `db(c, ctx)`, which
   * in multi mode is the request's tenant transaction, so the
   * db.transaction below is only a savepoint there and finishing it
   * proves nothing: the request can still roll back, and an event
   * captured now would count a run that never existed. Those callers
   * pass their deferAfterCommit. Orchestrator callers run on the owner
   * pool, where the transaction below really commits, and omit this.
   */
  defer?: (task: () => void) => void,
  // Explicit local mode is required before consulting host endpoint variables.
  mode?: "local" | "multi",
): Promise<AgentRun | "busy" | "gone" | typeof SWARM_FULL | OutOfCompute> {
  const result = await db.transaction(async (tx) =>
    values.type === "swarm" ? insertSwarmRun(tx, values, entitlements) : insertPipelineRun(tx, values, entitlements, mode ?? "multi"),
  );

  if (result !== "busy" && result !== "gone" && result !== SWARM_FULL && !("outOfCompute" in result)) {
    // The insert trigger derived organization_id from the parent row,
    // and RETURNING reads the row after BEFORE triggers ran, so the row
    // carries the tenant without another query.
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

/** The transaction handle drizzle hands the callback. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** One card, one agent, decided under the feature row's lock. */
async function insertPipelineRun(
  tx: Tx,
  values: PipelineNewRun,
  entitlements: Entitlements | undefined,
  mode: "local" | "multi",
): Promise<AgentRun | "busy" | "gone" | OutOfCompute> {
  /**
   * The lock also answers whose organization this is. Callers do not
   * pass it: `organization_id` on a run is derived by an insert
   * trigger from the feature, so the row being locked here is the
   * only place it can be read from before the insert exists.
   */
  const locked = await tx.execute(
    sql`select organization_id from features where id = ${values.featureId} for update`,
  );
  if (locked.rows.length === 0) return "gone" as const;
  const organizationId =
    (locked.rows[0] as { organization_id: string | null } | undefined)?.organization_id ?? null;

  const [active] = await tx
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, values.featureId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .limit(1);
  // Busy first: it is the more specific answer, and a card already
  // being worked is not a question about anybody's plan.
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

  // Only a person's explicit stage run can use their subscription. Swarms,
  // unattended gates, and remote runners keep their existing credentials.
  // An automatic retry retains the original binding, including an explicit
  // null. Reconnecting must not authorize an old run to spend a new account.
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
 * The same door for a swarm, decided under the swarm row's lock.
 *
 * A swarm is many agents on purpose, so "one card, one agent" is the
 * wrong rule here and each role gets its own. What does carry over is
 * where the answer is decided: one lock, taken before anything is
 * counted, so two starts racing each other serialize and the loser is
 * told the swarm is busy rather than adding a second planner or an
 * over-quota worker. The lock is also what a delete takes, so a start
 * racing a delete waits and then finds no row.
 */
async function insertSwarmRun(
  tx: Tx,
  values: SwarmNewRun,
  entitlements?: Entitlements,
): Promise<AgentRun | "busy" | "gone" | typeof SWARM_FULL | OutOfCompute> {
  // A caller bug, not a state: a worker or a sub planner without the
  // leaf it works is a run nothing could ever attribute or finish.
  if ((values.role === "worker" || values.role === "subplanner") && !values.swarmTaskId) {
    throw new Error(`a swarm ${values.role} run must name its task`);
  }

  /*
   * The ceilings come off the locked row as well as the tenant, which
   * is what makes the budget a real cap rather than a number on a
   * screen: two spawns racing each other would otherwise both read the
   * spend as it was before either of them started.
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

  /** Whether any run matching this is queued, starting, or running. */
  const anyActive = async (where: ReturnType<typeof and>): Promise<boolean> => {
    const [row] = await tx
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(and(inArray(agentRuns.status, ACTIVE_RUN_STATUSES), eq(agentRuns.swarmId, values.swarmId), where))
      .limit(1);
    return Boolean(row);
  };

  /*
   * One agent per task, whatever its role. A leaf's worker, its judge,
   * the resolver for its conflict and a sub planner on a group all work
   * the task's branch in the task's machine, and two of them at once is
   * two agents editing each other's work. The partial unique index on
   * agent_runs (swarm_task_id) is the backstop if a path ever skips
   * this lock.
   */
  if (values.swarmTaskId && (await anyActive(eq(agentRuns.swarmTaskId, values.swarmTaskId)))) {
    return "busy" as const;
  }

  if (values.role === "planner") {
    // One planner per swarm. The planner owns the tree, and two of
    // them editing it would each be working from a plan the other is
    // changing underneath.
    if (await anyActive(eq(agentRuns.role, "planner"))) return "busy" as const;
  } else if (values.role === "subplanner") {
    // Per group, which the task check above already answered: sub
    // planners decompose different branches of the tree and have no
    // reason to wait on each other.
  } else if (values.role === "worker") {
    // One agent per leaf was answered above. No more at once than the
    // swarm was allowed: counted here, under the lock, because the
    // ceiling is the whole reason a person sets it, and a check outside
    // the lock lets two spawns both see room.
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
    // The swarm's answer, not this leaf's: a caller spawning down a
    // list of leaves has to be able to tell "somebody is already on
    // this one" from "there is no room for any of them".
    if ((counted?.workers ?? 0) >= swarm.max_workers) return SWARM_FULL;
  } else if (values.role === "resolver") {
    // A resolver exists to answer a conflict, so with none waiting
    // there is nothing for it to do. One at a time as well: the merge
    // queue lands one branch at a time by construction.
    if (await anyActive(eq(agentRuns.role, "resolver"))) return "busy" as const;
    const [conflicted] = await tx
      .select({ id: swarmLandings.id })
      .from(swarmLandings)
      .where(and(eq(swarmLandings.swarmId, values.swarmId), eq(swarmLandings.status, "conflicted")))
      .limit(1);
    if (!conflicted) return "busy" as const;
  } else {
    // A judge, scoped the way its subject is: a leaf's judge was
    // answered by the task check above, a swarm's judge is one per
    // swarm.
    if (!values.swarmTaskId && (await anyActive(and(eq(agentRuns.role, "judge"), isNull(agentRuns.swarmTaskId))))) {
      return "busy" as const;
    }
  }

  const refused = await computeRefusalFor(swarm, entitlements);
  if (refused) return refused;

  /*
   * A planner run continues the conversation the planner run before it
   * left, whichever door starts it (a wake, a restart, a retry, a
   * reopen), so the rule is here rather than at each of them.
   */
  const cliSessionId =
    values.role === "planner" && !values.cliSessionId
      ? await plannerSessionToCarry(tx, { swarmId: values.swarmId, agentProfileId: values.agentProfileId })
      : (values.cliSessionId ?? null);
  const [run] = await tx.insert(agentRuns).values({ ...values, cliSessionId }).returning();
  if (!run) throw new Error("run insert returned no row");
  return run;
}

/** The swarm row's ceilings, as computeRefusalFor reads them. */
interface SwarmCeilings {
  organization_id: string | null;
  budget_usd: string | null;
  spent_measured_usd: string;
  spent_estimated_usd: string;
  spent_assumed_usd: string;
  spent_notional_usd: string;
}

/**
 * Whether the swarm may take another agent turn: the plan's hours,
 * then the swarm's own budget. Null when it may.
 *
 * Shared by the two ways a swarm's agent is given work: a new run
 * (insertSwarmRun) and a wake written into a planner held open between
 * turns (the coordinator, through swarmComputeRefusal). A held planner
 * that skipped this took paid turns the ordinary path would refuse.
 */
async function computeRefusalFor(swarm: SwarmCeilings, entitlements?: Entitlements): Promise<OutOfCompute | null> {
  const organizationId = swarm.organization_id ?? null;
  // The organization comes off the locked row, never off the caller:
  // the same reason as the card's path, and it is what makes the plan
  // question about the team whose swarm this is.
  if (entitlements?.canStartRun && organizationId) {
    const refusal = await entitlements.canStartRun(organizationId);
    if (refusal) return { outOfCompute: refusal.reason, cap: "plan" };
  }

  /**
   * Then the swarm's own dollar cap, and in this order for a reason.
   *
   * The plan is the deployment's business and comes back on its own (a
   * period rolls over, somebody allows overage); the budget is this
   * swarm's and only a person raises it. Asking the plan first means a
   * team that has run out of hours is told that, rather than being
   * told about a cap they would still be under.
   *
   * Notional spend is not counted, which is the one rule the budget
   * has that the plan does not: see the ledger. A local install
   * lending its runs a logged in subscription is spending nothing at
   * the margin, and stopping it at a cap would be refusing a swarm
   * over a list price somebody had already paid.
   *
   * It is a cap on starting, never on running. Concurrent agents may
   * take reported spend past the cap before any one of them finishes.
   * No agent is killed for money.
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

/**
 * The same check for a swarm by id, with its row locked the way a run
 * insert locks it, so a concurrent spawn reads the spend as this one
 * leaves it. Null for a swarm that is gone: there is nothing to refuse.
 */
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
