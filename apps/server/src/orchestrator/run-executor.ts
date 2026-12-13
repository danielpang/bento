import { plannerSessionStillThere } from "./swarm/planner-session.js";
import { hasPersonalKeys } from "../agent-accounts/credentials.js";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, sql } from "drizzle-orm";
import {
  WORKSPACE_ARTIFACT_DIR,
  type AgentCli,
  agentRunPrompt,
  customProviderRunError,
  forgetsBetweenRuns,
  liveIdleSeconds,
  modelGuidanceFor,
  resolveRepositoryCommands,
  trustedCostUsd,
  withProviderOutageAdvice,
  withTrustedCost,
  type AgentEvent,
  type RunOutcome,
} from "@bento/core";
import {
  getAdapter,
  runAgent,
  isSandboxHomePath,
  openLiveWire,
  writeFileCommand,
  type AgentAdapter,
  type BuildCommandInput,
  type LiveAsk,
  type LiveSession,
  type LiveWire,
  type McpFile,
  type CustomProviderSelection,
} from "@bento/agents";
import {
  agentProfiles,
  agentRuns,
  featureMessages,
  features,
  projects,
  repositories,
  runArtifacts,
  runEvents,
  sandboxes,
  stages,
  swarmLandings,
  swarmTasks,
  swarms,
} from "@bento/db";
import {
  AGENT_BINARIES,
  AGENT_CLI_BINARIES,
  collectExec,
  isExecTimeout,
  LineChannel,
  repositoryPathIn,
  sandboxErrorKind,
  toolchainBinaries,
  type ExecChunk,
  type PreparedRepository,
  type SandboxDriver,
  type SandboxHandle,
  SANDBOX_STOPPED_MESSAGE,
} from "@bento/sandbox";
import { captureJobErrors } from "../analytics.js";
import type { AppContext, InterruptOutcome } from "../context.js";
import { missingAgentTool, missingToolMessage } from "../tool-availability.js";
import {
  SANDBOX_GONE_AGENT_PREFIX,
  SANDBOX_STOPPED_AGENT_PREFIX,
  SANDBOX_REFUSED_AGENT_PREFIX,
  SANDBOX_STALLED_AGENT_PREFIX,
  SANDBOX_SESSION_LIST_PREFIX,
  RESTART_BEFORE_AGENT_PREFIX,
  PREVIOUS_AGENT_RUNNING_PREFIX,
  SWARM_BRANCH_LOST_MESSAGE,
} from "../infra-failures.js";
import { isBillable, provisionFault, type RunFault } from "./run-fault.js";
import { githubConnectionFor, reviewForBranch } from "../github.js";
import { createRepositorySeed, publishFeatureBranches } from "./publish.js";
import { applyPendingPullRequestUpdates } from "./pull-request-updates.js";
import { publishableRepositories, pushAfterEachTurn, pushToOpenPullRequests, settleTurnPushes, type CardPublishTarget } from "./pull-request-follow-up.js";
import { linkGitHubRemotes, refreshBaseBranches } from "./repo-remote.js";
import { branchForRun, cardBranch } from "./branch-rotation.js";
import { recoverAncestryPublishFailures } from "./rebase-run.js";
import { runRepositorySetup } from "./repo-setup.js";
import { captureRunArtifacts } from "./capture-artifacts.js";
import {
  SandboxProvisionError,
  provisionFailureCause,
  provisionFailureContext,
  provisionWorkspace,
} from "./sandbox-provision.js";
import { reportSandboxReady, runOwnerProperties, type SandboxOrigin, type SandboxReadyPhases } from "./sandbox-metrics.js";
export { sandboxProvisionConflict } from "./sandbox-provision.js";
import { allCandidates, driversForRun, driverForSandbox, SandboxDriverUnavailable, type ProvisionDrivers } from "./sandbox-driver.js";
import { evaluateFeatureGate } from "./gate-evaluator.js";
import { buildResolverPrompt, buildSessionPrompt, buildStagePrompt, PUBLISHING_REMINDER, repositoryInstructions } from "./prompt.js";
import { isSessionCard } from "./session-card.js";
import {
  buildPlannerPrompt,
  buildSubPlannerPrompt,
  quoteUntrusted,
  type StartBranchState,
} from "./swarm/planner-prompt.js";
import { buildWorkerPrompt } from "./swarm/worker-prompt.js";
import { isDocumentSwarm, SECTION_DIR } from "./swarm/deliverable.js";
import { buildFinalCheckPrompt, finalCheckFor, tasksOf } from "./swarm/final-check.js";
import { isSafeBranchName, taskTrailer } from "./swarm/branches.js";
import { confirmSwarmMessagesDelivered, requeueUndeliveredNodeMessages, takeNodeMessages } from "./swarm/node-messages.js";
import { exportSwarmBranch, swarmBranchName } from "./swarm/sandbox.js";
import { applyRunCharge, chargeForRun } from "./swarm/ledger.js";
import { accountForRun, personalEndpointRedirected, personalProvider } from "../agent-accounts/store.js";
import { proxyPersonalAccount } from "../agent-accounts/run.js";
import { resolveAgentEnv } from "./agent-env.js";
import { drivesRuns, runSlots } from "../env.js";
import { customProviderRunEnv } from "./custom-provider.js";
import { agentAuthEnv, agentAuthMounts, gitIdentityEnv } from "./agent-auth.js";
import { prepareRunMcp } from "./mcp-run.js";
import { proxyModelCredentials } from "./model-proxy-env.js";
import { BENTO_SERVER_ID } from "../mcp/bento-tools.js";
import { SWARM_DESIGN_PATH } from "./swarm/design-document.js";
import { loadPlanSources, PLAN_SOURCE_DIR, writePlanSourceFiles, type PlanSource } from "./swarm/plan-sources.js";
import { isBetaRun } from "../feature-flags.js";
import {
  extendRunGrant,
  revokeRunGrant,
  runGrantUses,
  runHadModelProxyFailure,
  sweepExpiredGrants,
} from "../mcp/grants.js";
import { sweepExpiredOAuth } from "../mcp/oauth-sweep.js";
import { shouldIncludeStageNotes, shouldShareAgentAuth } from "../settings.js";
import { captureRunQueueDepth } from "./queue-snapshot.js";
import { ACTIVE_RUN_STATUSES, projectHasRepositories, startRunIfIdle } from "./start-run.js";
import { enqueueRun, INTERACTIVE_POLL_SECONDS, QUEUE_POLL_SECONDS, RUN_WORKER_POLL_SECONDS } from "./queue.js";
import { registerSandboxOperationReconciliation } from "./sandbox-operations.js";
import { recordSandboxExecution, executionMatchesSandbox } from "./sandbox-execution.js";
import { pruneSandboxUsage } from "./sandbox-usage.js";
import { HIBERNATE_SANDBOX_QUEUE, MODAL_SWEEP_QUEUE, SandboxGone, scheduleSandboxHibernation, hibernateSandbox, sweepOrphanModalSandboxes, wakeSwarmSandbox } from "./hibernate-sandbox.js";
import { modalNetworkForProject, organizationRestrictsNetwork } from "./sandbox-network.js";
import { stopLeftoverAgent } from "./leftover-agent.js";
import { pipelineAgentBinaries } from "./pipeline-agents.js";
import { appendRunEvent } from "./transcript.js";
import {
  adoptRun,
  coalesced,
  confirmRunOwnership,
  endStdinUnlessDisowned,
  handleRunControl,
  holdRun,
  orphanedRuns,
  ownershipClaim,
  ownershipOf,
  releaseRun,
  requestRunAbort,
  RUN_HEARTBEAT_MS,
  RUN_LEASE_MS,
  yielded,
} from "./run-ownership.js";
import { isPersisted, loadPersistedIds, recoverMissedMessages } from "./recover-session.js";
import { compactedConversation } from "./conversation-history.js";
import { attachLiveConversation, cardConversation, headlessConversation, NOBODY_TO_ASK, type LiveConversation, type LiveConversationHandle } from "./live-session.js";
import { withdrawQuestions } from "./questions.js";
import { swarmLiveConversation } from "./swarm/live.js";
import { registerLinearJobs } from "./linear-sync.js";
import { registerModelCatalogJobs } from "./model-catalog.js";
import { queueRunFinishedSlack } from "./slack-notify.js";
import { registerSlackJobs } from "./slack-sync.js";
import { REAP_SANDBOX_QUEUE, reapFinishedSandboxes, reapFinishedSwarmSandboxes, runSandboxReapJob } from "./reap-sandbox.js";
import { latestConversationRun, resolveFollowUpRun } from "./stage-agent.js";
import { asPipelineRun, isPipelineRun, type PipelineRun } from "./pipeline-run.js";
import { describeRunSubject, type RunSubject } from "./run-subject.js";
import { enqueueSwarmTick, SWARM_TICK_QUEUE, tickAllLiveSwarms, tickSwarm } from "./swarm/coordinator.js";
import { SWARM_LAND_QUEUE, resumeClaimedLandings } from "./swarm/landing.js";
import { SWARM_PUSH_QUEUE, ensureSwarmPushWorker, remoteBranchBundles } from "./swarm/remote-branches.js";
import { reapIdleCardSandboxes } from "./idle-card-sandbox.js";
import { SWARM_START_OVER_QUEUE } from "./swarm/start-over.js";
import {
  claimQueuedMessages,
  confirmDelivered,
  markMessagesDelivered,
  requeueDanglingClaims,
  requeueMessages,
  requeueUndelivered,
} from "./messages.js";

/**
 * Executes one agent run end to end: sandbox, worktree, agent CLI,
 * event streaming, terminal status. Invoked by the run.execute pg-boss
 * worker; safe to retry because terminal states are only written once.
 */
export async function executeRun(ctx: AppContext, runId: string): Promise<void> {
  const [found] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!found) throw new Error(`run ${runId} not found`);
  if (found.status !== "queued") return; // already picked up
  /**
   * Which board this run belongs to, and everything that follows from
   * it, resolved once. The executor is one function for both: what
   * differs is the rows, the workspace, the prompt, the tools, the
   * artifact target, the board events and what settlement queues, and
   * every one of those is read off this rather than branched on here.
   */
  const subject = await describeRunSubject(ctx, found);
  const { run, profile, project, repoRows } = subject;
  const emitBoard = (status: string) => subject.emitBoard(status);
  /**
   * An agent needs a checkout. The console warns and refuses to start
   * one; this is the run that was queued before that check, or by a
   * door that did not have it.
   *
   * Cancelled, not failed, and not thrown. A throw left the row
   * queued, so the job retried and every boot requeued it. Failing it
   * told the card the agent had run and lost. Cancelling drops the
   * queued work without a failure, and the warning on the board is
   * what says why nothing started.
   */
  if (repoRows.length === 0) {
    console.warn(`run ${runId} cannot start: project ${project.id} has no repositories`);
    const [closed] = await ctx.db
      .update(agentRuns)
      .set({ status: "cancelled", endedAt: new Date(), error: null })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "queued")))
      .returning({ id: agentRuns.id });
    if (!closed) return;
    emitBoard("cancelled");
    ctx.bus.emitRunDone(runId, "cancelled");
    // Not billed: the agent never started. Announced so a queued run
    // does not sit open in analytics after the row is closed.
    await announceRunFinished(ctx, runId, "cancelled", false);
    // Settlement is what tells the card and the tree this run is over.
    // A pipeline card otherwise waits on an evaluation that never
    // comes, and a swarm leaf stays working with nobody on it. The
    // tick that follows does not start another agent while the project
    // still has no checkout.
    await subject.settle(ctx);
    return;
  }

  /**
   * Claimed atomically rather than checked then set. Boot recovery
   * re-queues run.execute for every run still waiting (its original
   * job may have died with the last process, or may still be sitting
   * in pg-boss), and a plain read-then-write would let two workers
   * both think they picked the run up. The compare-and-set makes
   * exactly one of them run the agent.
   */
  // The queue wait comes back with the claim, computed by the database
  // from its own queued_at and its own now(), so the number never
  // mixes this host's clock with the database's. Everything the
  // sandbox metric adds after this is a monotonic interval from here.
  // The claim names this process as the run's owner in the same
  // statement (run-ownership.ts), so no other server's boot or sweep
  // mistakes a run that is being provisioned here for an orphan.
  const [claimed] = await ctx.db
    .update(agentRuns)
    .set({ status: "starting", startedAt: new Date(), ...ownershipClaim(ctx) })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "queued")))
    .returning({
      id: agentRuns.id,
      queueWaitMs: sql<number>`(extract(epoch from (now() - ${agentRuns.queuedAt})) * 1000)::float8`,
    });
  if (!claimed) return; // a duplicate job claimed it first
  holdRun(ctx, runId);
  const claimedTick = performance.now();
  emitBoard("starting");

  // A live sandbox keeps the driver that created it. A card or swarm
  // with none follows the project's provider: "auto" on every project,
  // which on a hosted deployment is a sprite with Modal behind it,
  // unless an operator pinned the row by hand.
  let driver: SandboxDriver;
  let chosenDrivers: ProvisionDrivers;
  try {
    chosenDrivers = await driversForRun(ctx.db, ctx, subject, run.startedBy);
    driver = chosenDrivers.driver;
  } catch (err) {
    console.error(`sandbox provisioning failed for run ${runId}:`, err);
    // Choosing a driver reads only this deployment's configuration and
    // database, so its failure is Bento's.
    await finishRun(
      ctx,
      runId,
      { ok: false, error: `sandbox provisioning failed: ${describeSandboxError(err)}`, fault: "bento" },
      null,
    );
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }

  const adapter = getAdapter(profile.cli);
  // Resolved before provisioning because two places need it: the
  // sandbox mounts them, and the credential check below counts a
  // mounted login as a credential. A subscription login and an API key
  // are alternatives, and demanding the key while the login sits
  // mounted right there failed runs for people who had already paid.
  // Logins that live outside the filesystem (macOS keychain) travel as
  // env vars; a mount cannot carry them.
  //
  // Never for an ollama/ model: the run goes to Ollama, and a shared
  // Claude login would be sent to whatever server OLLAMA_BASE_URL names.
  //
  // Hosted credentials come from personal or organization storage,
  // never from the server's own environment: see resolveAgentEnv. Resolved here, ahead
  // of the logins, because it decides whether the run goes to Ollama.
  let resolvedCredentials: Awaited<ReturnType<typeof resolveAgentEnv>>;
  let customProvider: Awaited<ReturnType<typeof customProviderRunEnv>>;
  try {
    resolvedCredentials = await resolveAgentEnv(
      ctx,
      project.organizationId,
      adapter,
      profile.model,
      driver,
      run.startedBy,
      run.personalCredentialIds,
    );
    customProvider = await customProviderRunEnv(ctx, project.organizationId, profile.cli, profile.model, run.startedBy, run.personalCredentialIds);
  } catch {
    await finishRun(ctx, runId, { ok: false, fault: "bento", error: hasPersonalKeys(run.personalCredentialIds)
      ? "Your personal API key or provider configuration changed. Check Agents and start a new run."
      : "Bento could not read this run's model credentials. Please try again." }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }
  const { env: resolvedEnv, missing, ollama: onOllama } = resolvedCredentials;
  // A custom provider key is sufficient. Forwarding every other
  // provider key would give this sandbox credentials it does
  // not need, and a shared local login can mount read-only state.
  const subscriptionProvider = run.personalAccountId && personalProvider(profile.cli, profile.model);
  const redirectedSubscription = subscriptionProvider && await personalEndpointRedirected(
    ctx.db, project.organizationId, subscriptionProvider, ctx.env.BENTO_MODE, run.personalCredentialIds,
  );
  const personalAccount = run.personalAccountId && subject.kind === "pipeline" && !customProvider && !onOllama && !redirectedSubscription
    ? await accountForRun(ctx, run.startedBy, project.organizationId, profile.cli, profile.model) : null;
  // A pinned subscription never silently falls back to billed API calls.
  if (run.personalAccountId && (!personalAccount || personalAccount.id !== run.personalAccountId || personalAccount.reconnectRequired)) {
    await finishRun(ctx, runId, { ok: false, error: "Your personal account connection changed or needs reconnecting. Start a new run after checking Agents." }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }
  const agentEnv = customProvider || personalAccount ? {} : resolvedEnv;
  const sharesLogin = !onOllama && !customProvider && !personalAccount && !hasPersonalKeys(run.personalCredentialIds);
  const authEnv = sharesLogin ? await agentAuthEnv(ctx, adapter) : {};
  /**
   * When the login arrives as an env token, the config mounts are not
   * just redundant, they are harmful: they arrive read-only, and Claude
   * Code's Bash tool writes session state under ~/.claude, so every
   * shell call in the sandbox died with EROFS. A writable, empty config
   * home plus the token is a working agent; a mounted read-only one is
   * an agent that cannot run a single command.
   */
  const authMounts = !sharesLogin || Object.keys(authEnv).length > 0 ? [] : await agentAuthMounts(ctx, adapter);
  /**
   * Whether this run is about to spend a subscription rather than a
   * key, recorded now rather than asked at the end.
   *
   * The ledger needs it to decide whether a printed cost is a real
   * charge or a list price somebody had already paid, and the setting
   * behind it can be changed while a run is in flight. Asked at the
   * end, a run that borrowed a login would be billed against the
   * budget because somebody turned sharing off in the meantime.
   *
   * It is what was actually handed over, not what the setting says: a
   * deployment with sharing on but no login on disk gives the agent an
   * API key, and that run's spend is as real as any other.
   */
  const sharedAgentAuth = Boolean(personalAccount) || authMounts.length > 0 || Object.keys(authEnv).length > 0;
  if (sharedAgentAuth) {
    await ctx.db.update(agentRuns).set({ sharedAgentAuth: true }).where(eq(agentRuns.id, runId));
  }

  /**
   * The transcript starts before the sandbox does. Provisioning a cold
   * sprite is minutes of real work (machine creation, tool install,
   * clones), and a card that sits silent for all of it reads as hung,
   * so the driver reports each step through saySystem as it happens.
   */
  const sayAsUser = (text: string) =>
    appendRunEvent(ctx, runId, { type: "message", role: "user", text });
  /**
   * `step` marks the routine line of a boot step that is under way.
   * Every one is still a row in the transcript; a console draws a run
   * of them as one line that changes (`foldProgress` in @bento/core).
   */
  const saySystem = (text: string, options?: { step?: boolean }) =>
    appendRunEvent(ctx, runId, { type: "message", role: "system", text, ...(options?.step ? { progress: true } : {}) });
  // The prompt the user typed is their own line in the conversation,
  // so it opens the transcript the way it would in a chat. Generated
  // prompts stay out: a stage run's prompt is empty here, and the
  // judge's and the rebase run's would read as messages nobody sent.
  if (run.prompt && run.role === "stage") await sayAsUser(run.prompt);
  if (run.role === "rebase") {
    await saySystem(
      "Resolving merge conflicts: the agent rebases the branch onto the latest base branch, and the server force pushes it with lease protection when the run finishes.",
    );
  }

  const customProviderError = customProvider && customProviderRunError(customProvider, profile.cli);
  if (customProvider && (
    customProviderError || !(await isBetaRun(ctx, { actingUserId: run.startedBy, projectOwnerId: project.ownerId, organizationId: project.organizationId }))
  )) {
    await finishRun(ctx, runId, {
      ok: false,
      error: customProviderError ?? "This custom provider is not available for this run.",
    }, null);
    emitBoard("failed");
    // Through the subject, like every other failure here: a card's
    // settlement is its gate, a swarm's is the reconciler, and a swarm
    // run has no feature to name.
    await subject.settle(ctx);
    return;
  }

  const disk = await ctx.diskSpace?.check().catch(() => null);
  if (disk?.warning) await saySystem(disk.warning);

  let handle: SandboxHandle;
  let executionSandbox: { id: string; generation: number } | undefined;
  let prepared: PreparedRepository[] = [];
  /**
   * How long the driver alone took, and what it did, for the sandbox
   * metric. Timed around the provisionWorkspace call itself, after
   * its input is built: the input's own queries and bundling are not
   * the driver's to answer for.
   */
  let provisionMs = 0;
  let readyPhases: SandboxReadyPhases = {};
  let sandboxOrigin: SandboxOrigin = "new";
  const publisher = await githubConnectionFor(ctx, subject.organizationId);
  /**
   * Named out here because publishing needs it again once the run ends.
   *
   * A card whose pull request has been merged gets a new branch here,
   * off the base branch, rather than going on committing to the one
   * that landed. Only for work runs: a judge reads what a stage did,
   * and a rebase run exists to fix a pull request that is still open,
   * so neither is a card being asked for something new.
   *
   * Only a card rotates at all. A swarm's branches belong to the merge
   * queue, and a worker's is per task rather than per pull request, so
   * a swarm run has no landed pull request to be moved off.
   */
  const rotation =
    subject.kind === "pipeline" && subject.run.role === "stage"
      ? await branchForRun(ctx.db, publisher, { featureId: subject.feature.id, branch: subject.branch })
      : { branch: subject.branch, replaced: [] as Awaited<ReturnType<typeof branchForRun>>["replaced"] };
  const { branch, replaced } = rotation;
  if (replaced.length > 0) {
    const numbers = replaced.map((pr) => `#${pr.number}`);
    const landed =
      numbers.length === 1
        ? `Pull request ${numbers[0]} merged`
        : `Pull requests ${numbers.slice(0, -1).join(", ")} and ${numbers.at(-1)} merged`;
    await saySystem(
      `${landed}, so this card continues on a new branch, ${branch}, started from the base branch. The next publish opens a new pull request.`,
    );
    // The new branch starts at origin/<base>, so origin/<base> had
    // better be the merge. Clone drivers fetch it themselves. Host
    // drivers share a checkout and only see what was last fetched there.
    if (driver.workspace === "host") {
      await refreshBaseBranches(repoRows.map((r) => ({ localPath: r.localPath, defaultBranch: r.defaultBranch })));
    }
  }
  // Hoisted above provisioning because both the provision guard and the
  // MCP attach after it read this.
  const restrictNetwork = await organizationRestrictsNetwork(ctx, subject.organizationId);
  try {
    // The allowlist is built when Modal may make this machine, which
    // on "auto" includes a Modal fallback behind a sprite that cannot
    // honor the restriction and so is never asked.
    const modalNetwork =
      restrictNetwork && allCandidates(chosenDrivers).some((d) => d.provider === "modal")
        ? await modalNetworkForProject(ctx, project.id, subject.organizationId, profile.cli, profile.model, run.startedBy, run.personalCredentialIds)
        : {};
    // The workspace, from the function both boards provision through.
    // Modal restore, the restricted-host list, and the sandboxes row
    // live in that function, so a swarm and a card take the same path.
    const provisionInput: Parameters<typeof provisionWorkspace>[1] = {
      driver,
      fallbackDrivers: chosenDrivers.fallbacks,
      selection: chosenDrivers.selection,
      startedBy: run.startedBy,
      run: { id: runId, role: run.role, type: run.type },
      projectId: project.id,
      organizationId: subject.organizationId,
      workspaceKey: subject.workspaceKey,
      branch,
      repoRows,
      authMounts,
      restrictNetwork,
      owner: subject.sandboxOwner,
      restartedRepoUrls: replaced.map((pr) => pr.repoUrl),
      ...(modalNetwork.allowedHosts ? { allowedHosts: modalNetwork.allowedHosts } : {}),
      /**
       * Install only the CLI this run spawns. Every other agent is an
       * installer on the critical path of a run that will never call
       * it: a card's first stage used to wait for the agents of every
       * later stage, and a swarm's machine for all ten.
       *
       * Safe because this is asked before every run. A stage that runs
       * a different agent, one whose agent was changed after the card
       * got its machine, a judge, or an agent a person picks by hand
       * names its own CLI here, and the driver installs it when the
       * machine does not have it.
       */
      agentBinaries: toolchainBinaries([profile.cli]),
      /**
       * A Modal machine comes from an image built once per set of
       * CLIs, so there the wider set costs nothing and is still worth
       * asking for: a later run finds its agent already there,
       * including on a locked network no installer can cross. A card
       * asks for its pipeline's agents. A swarm has no pipeline to
       * ask, and its planner, resolvers and workers can each run a
       * different agent in one machine, so it asks for all of them,
       * which is what every swarm image held before runs named their
       * own CLI. Without this a swarm's image would hold the first
       * run's agent alone.
       *
       * Only when Modal may make the machine. Nothing else reads it,
       * and the pipeline's set is two queries between the claim and
       * the agent.
       */
      ...(allCandidates(chosenDrivers).some((candidate) => candidate.provider === "modal")
        ? {
            imageAgentBinaries:
              subject.kind === "pipeline"
                ? await pipelineAgentBinaries(ctx.db, { pipelineId: subject.feature.pipelineId, runCli: profile.cli })
                : AGENT_BINARIES,
          }
        : {}),
      /**
       * A leaf's branch starts from the swarm's branch, never from the
       * repository's default branch: the swarm's branch is where every
       * leaf before it landed, and a worker that did not start there
       * writes against code the swarm has already moved past.
       */
      ...(subject.kind === "swarm" && subject.task && subject.swarm.branchName
        ? { startFromBranch: subject.swarm.branchName }
        : {}),
      /**
       * And the swarm's own branch starts from the branch a person
       * named, when they named one.
       *
       * Only for the swarm's own workspace, which is where the planner
       * works and where the merge queue lands: once the swarm's branch
       * exists, every leaf is cut from it by the clause above, so this
       * decides only where the swarm itself began. Naming a branch
       * that is not there is a refusal from git at this point rather
       * than a silent start from the default branch, which is the
       * right way round: a swarm quietly started from main when a
       * person asked for their feature branch would produce a pull
       * request undoing everything on it.
       */
      ...(subject.kind === "swarm" && !subject.task && subject.swarm.startBranch
        ? { startFromBranch: subject.swarm.startBranch }
        : {}),
      // What the swarm says about where its agents work.
      // A card has no such promise, so it passes none.
      ...(subject.kind === "swarm" ? { workerIsolation: subject.workerIsolation } : {}),
      /**
       * And, on a driver whose sandboxes hold their own clones, the
       * swarm's branch itself. It is not on any remote until the swarm
       * finishes, so a worker there has no other way to reach it, and
       * a worker that started from the repository's default branch
       * would be writing against code every landed leaf has moved
       * past. Read out of the swarm's own machine.
       */
      ...(subject.kind === "swarm" && subject.task && subject.swarm.branchName && driver.workspace === "clone"
        ? { startFromBundles: await swarmBranchBundles(ctx, subject.swarm, repoRows) }
        : {}),
      /**
       * And the swarm's own machine, made again after it was lost, is
       * made on the branch GitHub holds for it, so every task that
       * landed is still there. A first machine, or one still standing,
       * has nothing to restore.
       */
      ...(subject.kind === "swarm" && !subject.task && driver.workspace === "clone"
        ? await swarmRestoreBundles(ctx, subject.swarm, repoRows)
        : {}),
      /**
       * And a card whose machine is gone (released after it sat idle, or
       * lost) is made again on the branch Bento pushed for it, rather
       * than cut from the base branch without its work.
       */
      ...(subject.kind === "pipeline" && driver.workspace === "clone"
        ? await cardRestoreBundles(ctx, subject.feature, branch, repoRows, saySystem)
        : {}),
      say: saySystem,
    };
    const provisionStarted = performance.now();
    const workspace = await provisionWorkspace(ctx, provisionInput);
    provisionMs = performance.now() - provisionStarted;
    readyPhases = { ...workspace.timings };
    sandboxOrigin = workspace.origin;
    handle = workspace.handle;
    executionSandbox = workspace.sandboxRow;
    prepared = workspace.prepared;
    // The driver that made the machine, which on "auto" is the fallback
    // when the first choice could not. Everything from here (exec,
    // attach, destroy) goes through the owner of the handle.
    driver = workspace.driver;
    // A swarm records the branch and the machine it just got, so
    // stopping it can find both without rebuilding their names.
    if (subject.kind === "swarm" && workspace.sandboxRow) {
      await recordSwarmWorkspace(ctx, subject, workspace.sandboxRow.id, branch);
    }

    // Link the run to its sandbox so rollback can find it later. The
    // upsert always returns the row, so there is no fallback select to
    // race with anything. The provider goes on the run as well, from
    // the handle the driver that answered returned: the sandbox row's
    // provider is rewritten when the owner's machine is made again, so
    // only the run can say later which provider it ran on.
    await ctx.db
      .update(agentRuns)
      .set({
        sandboxProvider: workspace.handle.provider,
        ...(workspace.sandboxRow ? { sandboxId: workspace.sandboxRow.id } : {}),
      })
      .where(eq(agentRuns.id, runId));
  } catch (err) {
    /*
     * The swarm's branch is gone with tasks landed on it, and nothing
     * was provisioned: a machine made now would hold a branch without
     * them. Its own sentence, in the transcript and on the record,
     * which the coordinator's restart rules read, and its own source
     * in error tracking, because it is landed work lost, not a
     * provider having a bad minute.
     */
    if (err instanceof SwarmBranchLost) {
      console.error(`run ${runId} refused: ${err.message}`);
      ctx.analytics?.captureException(err, run.startedBy, subject.organizationId, {
        run_id: runId,
        swarm_id: err.swarmId,
        ...runOwnerProperties(subject.sandboxOwner),
        source: "swarm_branch_lost",
      });
      await saySystem(SWARM_BRANCH_LOST_MESSAGE);
      await finishRun(ctx, runId, { ok: false, error: SWARM_BRANCH_LOST_MESSAGE, fault: "sandbox" }, null);
      emitBoard("failed");
      await subject.settle(ctx);
      return;
    }
    /**
     * The log and error tracking get every attempt with its provider,
     * phase and blame. The run record gets what the person can act
     * on: the project's own failure in the driver's words, or, when
     * the providers failed, one generic sentence that names none of
     * them. The "sandbox provisioning failed:" prefix stays on both,
     * because the coordinator's restart rules read it. Whether the run
     * is billed comes from the error itself (provisionFault), not from
     * these words.
     */
    const reported = provisionFailureCause(err);
    const attempts = err instanceof SandboxProvisionError ? err.describeFailures() : [];
    console.error(`sandbox provisioning failed for run ${runId}:`, reported, ...(attempts.length > 0 ? [attempts] : []));
    ctx.analytics?.captureException(reported, run.startedBy, subject.organizationId, {
      run_id: runId,
      ...runOwnerProperties(subject.sandboxOwner),
      source: "sandbox_provision",
      error_kind: sandboxErrorKind(reported),
      ...(err instanceof SandboxProvisionError ? { blame: err.blame, attempts } : {}),
      ...provisionFailureContext(err),
    });
    const shown =
      err instanceof SandboxProvisionError && err.blame === "provider" ? err.message : describeSandboxError(reported);
    await finishRun(
      ctx,
      runId,
      { ok: false, error: `sandbox provisioning failed: ${shown}`, fault: provisionFault(err) },
      null,
    );
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }

  /**
   * The provider keys this tool can send through the model proxy are
   * swapped for the run's grant token here (multi mode, and local mode
   * on Docker unless it is turned off), once the driver that made the
   * machine is known (it decides the address the sandbox reaches the
   * proxy on) and the machine itself is there for a local run to ask
   * whether it can reach the proxy at all. The grant is minted now, ahead of
   * MCP, which then joins it rather than minting a token that would
   * replace the one this environment holds.
   *
   * A grant that cannot be minted is a database this server could not
   * write, so the run ends as Bento's failure rather than starting
   * with keys it was meant not to have.
   */
  let runEnv: Record<string, string>;
  let grantToken: string | null;
  try {
    ({ env: runEnv, grantToken } = personalAccount ? await proxyPersonalAccount(ctx, {
      runId, organizationId: subject.organizationId, actingUserId: run.startedBy,
      ...(subject.kind === "swarm" ? { swarmId: subject.swarm.id } : {}),
      driver, cli: profile.cli, account: personalAccount, sessionKey: subject.kind === "pipeline" ? subject.feature.id : runId,
    }) : await proxyModelCredentials(ctx, {
      runId,
      organizationId: subject.organizationId,
      actingUserId: run.startedBy,
      ...(subject.kind === "swarm" ? { swarmId: subject.swarm.id } : {}),
      adapter,
      driver,
      handle,
      env: agentEnv,
      personalCredentialIds: run.personalCredentialIds,
      say: saySystem,
    }));
  } catch (err) {
    console.error(`could not mint the model proxy grant for run ${runId}:`, err);
    ctx.analytics?.captureException(err, run.startedBy, subject.organizationId, {
      run_id: runId,
      source: "model_proxy_grant",
    });
    await finishRun(
      ctx,
      runId,
      { ok: false, error: "Bento could not prepare this run's model credentials. Please try again.", fault: "bento" },
      null,
    );
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }

  // MCP servers are attached before the command is built, so the
  // gateway flags can join the argv. Never fails the run: an
  // unattachable server is left out with a transcript note.
  const { extraArgs: mcpArgs, cardTools, env: mcpEnv } = await prepareRunMcp(ctx, {
    runId,
    organizationId: subject.organizationId,
    actingUserId: run.startedBy,
    driver,
    adapter,
    handle,
    restrictNetwork,
    mountedConfigPaths: authMounts.map((m) => m.containerPath),
    // Bento's own tools: how a swarm agent acts on the plan, and how a
    // card's agent splits work too large for one branch and says what
    // its pull request should read. Both boards travel the same list,
    // so one rule decides what happens when a team server claims one
    // of these names.
    //
    // A card's run gets them whatever the beta flag says. Main took
    // that gate off when the pull request tools joined the set, and
    // neither of those needs a person to opt in.
    ownServers: [
      ...subject.ownMcpServers,
      ...(subject.kind === "pipeline" ? [{ id: BENTO_SERVER_ID, slug: BENTO_SERVER_ID }] : []),
    ],
    ...(subject.kind === "swarm" ? { swarmId: subject.swarm.id } : {}),
    grantToken,
    say: saySystem,
  });

  // Commits land as the user rather than a placeholder. The adapter's
  // own variables go first, so anything the organization saved under
  // the same name wins: pool's base URL defaults to Poolside Platform
  // here and to an enterprise endpoint when one is stored.
  // A shared login is a credential, whether it arrives as a mount or an
  // env var. Only when none of the three exists does the run stop here.
  if (!customProvider && !personalAccount && missing.length > 0 && authMounts.length === 0 && Object.keys(authEnv).length === 0) {
    // The pointer has to name a door that exists where the reader is.
    // Multi mode stores keys under Agents, Model provider keys. Local
    // mode stores them through bento setup, or shares this machine's
    // agent logins. And when sharing is already on but this machine has
    // no login for the tool, saying "turn on sharing" would point at a
    // switch already flipped.
    // An Ollama run shares no login, so the fixes worth naming are
    // Ollama's own: the key, or a server of the organization's own.
    const canShareLogin = !onOllama && Boolean(adapter.configPaths?.length);
    const sharing = canShareLogin && ctx.env.BENTO_MODE !== "multi" && (await shouldShareAgentAuth(ctx));
    const toolName = modelGuidanceFor(profile.cli)?.label ?? profile.cli;
    await finishRun(
      ctx,
      runId,
      {
        ok: false,
        error: missingRequiredEnvMessage({
          missing,
          toolName,
          cli: profile.cli,
          mode: ctx.env.BENTO_MODE === "multi" ? "multi" : "local",
          onOllama,
          sharing,
          canShareLogin,
        }),
      },
      null,
    );
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }

  // On the local process driver the agent's CLI is the person's own and
  // nothing installs it, so one that is not on this computer's PATH ends
  // the run here, in a sentence that says how to install it, rather than
  // at a spawn that fails with "not found" after "Starting agent.". A
  // card moving into a stage reaches this with nobody at a composer to
  // refuse, so the session route's check does not cover it. After the
  // credentials check, which has always been the first thing a run with
  // nothing set up says.
  const absentTool = await missingAgentTool(ctx, driver, profile.cli);
  if (absentTool) {
    await finishRun(ctx, runId, { ok: false, error: missingToolMessage(driver.provider, absentTool, profile.cli) }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }
  // Snapshot before the agent touches anything, so this run can be
  // undone wholesale. Drivers without snapshots (Docker) rely on git.
  if (driver.snapshot) {
    const snapshotStarted = performance.now();
    try {
      const checkpointId = await driver.snapshot(handle, subject.snapshotLabel);
      await ctx.db.update(agentRuns).set({ checkpointId }).where(eq(agentRuns.id, runId));
    } catch (err) {
      // A missing snapshot costs rollback, not the run. Said here,
      // because a checkpoint call that hits its bound used to sit
      // silent until the stall reaper, with nothing in the transcript
      // to say the snapshot was the call that stopped answering.
      console.error(`could not snapshot before run ${runId}:`, err);
      ctx.analytics?.captureException(err, run.startedBy, subject.organizationId, {
        run_id: runId,
        source: "sandbox_snapshot",
      });
      await saySystem(
        "Could not save a snapshot of the sandbox before the agent starts. This run cannot be rolled back to this point, and the agent is starting anyway.",
      );
    }
    readyPhases.snapshotMs = performance.now() - snapshotStarted;
  }

  /**
   * The repositories' own setup commands, before the agent starts.
   *
   * A sandbox carries git and the agent CLIs and no language runtime,
   * so this is where a project's toolchain arrives. It runs once per
   * sandbox: the machine outlives the run that made it, so a card pays
   * the install on its first stage and starts warm on the rest.
   */
  /*
   * Except for a swarm whose deliverable is a document, where the
   * setup command is skipped outright.
   *
   * A repository's setup command installs the toolchain its code is
   * built with, and a leaf that writes prose builds nothing: the
   * install is minutes per worker spent on a toolchain no agent in
   * this swarm will invoke, and on a hosted deployment it is minutes
   * per machine, once per section. Skipped rather than run and
   * ignored, which is the only version of "skipped" that is worth
   * anything.
   */
  const skipSetup = subject.kind === "swarm" && isDocumentSwarm(subject.swarm);
  const setupStarted = performance.now();
  const setupFailure = skipSetup
    ? null
    : await runRepositorySetup(ctx, {
        driver,
        handle,
        repositories: repoRows.map((row) => ({
          name: row.name,
          setupCommand: row.setupCommand,
          cwd: repositoryPathIn(handle.workdir, row.name),
        })),
        say: saySystem,
      });
  if (!skipSetup) readyPhases.setupMs = performance.now() - setupStarted;
  if (setupFailure) {
    await saySystem("Dependency setup needs attention. Starting the agent with the error details so it can diagnose and repair the environment.");
  }

  const { argv, live, liveChannel, wire, workdir, toolEnv, files } = await buildRunCommand(ctx, {
    driver,
    subject,
    adapter,
    prepared,
    handle,
    sendInitialPrompt: true,
    mcpArgs,
    cardTools,
    setupWarning: setupFailure,
    credentials: runEnv,
    ...(customProvider?.selection ? { customProvider: customProvider.selection } : {}),
  });

  const execEnv = {
    ...mergeAgentExecEnv(toolEnv, runEnv, authEnv, await gitIdentityEnv(ctx)),
    ...(customProvider?.env ?? {}),
    ...mcpEnv,
  };

  // Files the tool reads settings from, written before every run because
  // the sandbox outlives it. A failed write is said in the transcript,
  // ahead of whatever the tool then reports without it.
  for (const file of files) {
    // No sandbox: the agent's home is the operator's own.
    if (driver.provider === "local-process" && isSandboxHomePath(file.path)) {
      await saySystem(
        `Not writing ${file.path} on this machine, because it would replace your own file, so ${profile.cli} starts without it.`,
      );
      continue;
    }
    const written = await collectExec(driver.exec(handle, writeFileCommand(file), { timeoutMs: 60_000 }));
    if (written.exitCode !== 0) {
      if (personalAccount) {
        await finishRun(ctx, runId, { ok: false, error: "Bento could not write the personal account proxy configuration. Please try again.", fault: "bento" }, null);
        emitBoard("failed");
        await subject.settle(ctx);
        return;
      }
      await saySystem(`Could not write ${file.path} into the sandbox, so ${profile.cli} starts without it.`);
    }
  }

  /**
   * A resumed conversation may have a hole: the previous run's agent
   * kept working after a restart detached it, and what it said reached
   * nobody. The CLI's session record in this sandbox still holds those
   * messages, so they are read back and appended here, before the
   * resumed process starts, where the user is about to look. Never on
   * a fresh session, which has nothing to have missed.
   */
  if (run.cliSessionId && subject.kind === "pipeline") {
    await recoverMissedMessages(ctx, {
      driver,
      handle,
      adapter,
      featureId: subject.feature.id,
      runId,
      sessionId: run.cliSessionId,
      cwd: workdir,
    });
  }

  /**
   * A planner run resumes the planner's session (plannerSessionToCarry),
   * and the session is a file in the swarm's machine. A machine made
   * again since does not have it, so the file is looked for first, and
   * a run that would have failed at the resume goes in fresh instead,
   * with the opening prompt every planner run used to get.
   */
  if (run.cliSessionId && subject.kind === "swarm" && run.role === "planner") {
    const there = await plannerSessionStillThere({ driver, handle, adapter, sessionId: run.cliSessionId, cwd: workdir });
    if (!there) {
      await ctx.db.update(agentRuns).set({ cliSessionId: null }).where(eq(agentRuns.id, runId));
      run.cliSessionId = null;
    }
  }

  /**
   * One task, one agent, in the machine as well as in the rows. A
   * restart that could not reattach closed its run and left the agent
   * running, and a second one started here would commit to the same
   * branch beside it. A machine made for this run cannot hold one.
   */
  if (subject.kind === "swarm" && subject.task && sandboxOrigin !== "new" && driver.attach) {
    const leftover = await stopLeftoverAgent(driver, handle, await leftoverAgentCommands(ctx, subject.task.id, argv));
    if (leftover === "stopped") {
      await saySystem("An agent from an earlier run of this task was still running in its sandbox, so it was stopped first.");
    } else if (leftover === "unanswered") {
      await finishRun(ctx, runId, {
        ok: false,
        error: `${SANDBOX_SESSION_LIST_PREFIX}, so a second agent was not started.`,
        fault: "sandbox",
      }, null);
      emitBoard("failed");
      await subject.settle(ctx);
      return;
    } else if (leftover === "running") {
      await finishRun(ctx, runId, {
        ok: false,
        error: `${PREVIOUS_AGENT_RUNNING_PREFIX}, so a second agent was not started beside it.`,
        fault: "bento",
      }, null);
      emitBoard("failed");
      await subject.settle(ctx);
      return;
    }
  }

  let result;
  const controller = new AbortController();
  ctx.running.set(runId, controller);

  let liveSession: LiveConversationHandle | null = null;
  /**
   * Every run on a live adapter gets a conversation, because the
   * conversation is what ends the process: stdin stays open until this
   * side closes it. A card's parks messages on the card and asks the
   * stage's gate whether to stay open; a swarm planner's or worker's is
   * decided in swarm/live.ts; every other role is headless and closes
   * after its first turn. Only a run somebody can talk to is registered
   * for delivery.
   */
  if (live && liveChannel && wire) {
    const conversation = withTurnPush(ctx, runId, subject, await liveConversationFor(ctx, subject, driver), {
      publisher, branch, repoRows, prepared, handle, driver, say: saySystem,
    });
    const liveHold = attachLiveConversation({
      runId,
      wire,
      liveChannel,
      conversation: conversation ?? headlessConversation(),
      holdUntil: Date.now() + ctx.env.BENTO_RUN_TIMEOUT_MIN * 60_000 - HOLD_MARGIN_MS,
      mayEnd: () => confirmRunOwnership(ctx, runId),
      sayAsUser,
      saySystem,
      sayAsked: (questionId, asked) => sayAsked(ctx, runId, questionId, asked),
      onTurnState: (state) => ctx.bus.emitRunTurn(runId, state),
    });
    // The message route (a card's, or a swarm's for a node) and the
    // swarm coordinator deliver through this handle; seq stays a
    // single-writer counter because the insert happens here.
    if (conversation) {
      ctx.liveInputs.set(runId, {
        delivery: live.delivery,
        deliver: liveHold.deliver,
        // A card's stage run only, as the interrupt route allows: its
        // conversation is the one that waits after an interrupt. A
        // swarm's interrupted turn would end as a failure handed to the
        // planner, and a judge or rebase should end, not pause.
        ...(interruptible(subject) ? { interrupt: interruptOrStop(ctx, runId, liveHold) } : {}),
        waiting: liveHold.waiting,
        close: liveHold.dispose,
        // How a nudge from another server's message route reaches
        // this session: the row is committed there, claimed here. It
        // carries a person's answers to the agent's questions too.
        pump: liveHold.pump,
      });
    }
    liveSession = liveHold;
  }
  // Should another server adopt this run (this process suspended past
  // its lease), the hold timer must not close stdin under the new
  // owner. The stream itself is left to run; see disownRun.
  ownershipOf(ctx).onDisown.set(runId, () => liveSession?.detach());

  /**
   * A live conversation can settle rather than exit: after each
   * finished turn, messages that parked meanwhile are fed in, oldest
   * first. On a manual stage or in a session, with nothing waiting,
   * the process stays open for the idle window (liveIdleSeconds) so
   * the user can keep talking without a second run, and a swarm planner stays open while its workers are
   * going. Automatic stages, failed turns, judge runs, and swarm
   * workers still close stdin immediately, because their gate, or the
   * planner, has to run.
   */
  const onTurnFinished = async (ok: boolean, interrupted = false) => {
    if (!liveSession) return;
    await liveSession.onTurnFinished(ok, interrupted);
  };
  // Two lines bracket a streamed agent's launch. The first says the CLI
  // is being spawned; the second, on its first event, that it came up
  // and is working. Between "running" and the agent's first message can
  // be a long model turn, and these are what separate that wait from a
  // CLI that never started. Text-mode adapters emit their only event at
  // exit, so they skip the second line.
  await saySystem("Starting agent.", { step: true });
  /**
   * The end of the wait the sandbox metric measures: an agent working
   * in a machine. For a streamed CLI that is its first event, so a
   * CLI that never comes up reports nothing. A text-mode CLI says
   * nothing until it exits, so its spawn is the nearest moment there
   * is. Reported from the spawn and not from the driver's answer,
   * because a machine with no agent in it yet is not what the person
   * was waiting for.
   */
  const reportAgentUp = () =>
    reportSandboxReady(ctx.analytics, {
      run: { id: runId, role: run.role, type: run.type },
      provider: handle.provider,
      selection: chosenDrivers.selection,
      origin: sandboxOrigin,
      queueWaitMs: claimed.queueWaitMs,
      sinceClaimMs: performance.now() - claimedTick,
      provisionMs,
      phases: readyPhases,
      projectId: project.id,
      organizationId: subject.organizationId,
      userId: run.startedBy,
      owner: subject.sandboxOwner,
      ...(subject.kind === "pipeline" ? { stageId: subject.stage.id } : {}),
    });
  if (!announcesLaunchOnFirstEvent(adapter)) reportAgentUp();
  let agentReported = false;
  let sessionRecorded = false;
  // Whether the last turn was one a person interrupted: a run that then
  // ends with nobody writing is stopped, not failed (see settleAgentResult).
  let lastTurnInterrupted = false;
  /**
   * Running means the agent process is about to be in the sandbox.
   *
   * Not the claim, and not the end of provisioning. Both of those
   * leave the row at starting: a deploy in that window has no agent
   * session to reattach to, and the swarm board must not say the
   * task is working while setup is still installing. This is the
   * last write before the exec, so a restart after it can attach
   * to the process this call starts. agentStartedAt is the long-run
   * clock. startedAt stays the claim, which is what billing measures.
   *
   * Compare and set, like the claim. A handler that hung in its sandbox
   * can come back after reapStalledRuns closed its run, possibly from
   * another machine where no abort could reach it, and an unconditional
   * write would turn that failed run back into a running one, and start
   * an agent, while the swarm or card has already moved on without it.
   */
  const [stillOurs] = await ctx.db
    .update(agentRuns)
    // Whether it goes live is recorded with the start, for a reattach
    // to speak to the process the same way (see liveSessionFor).
    .set({ status: "running", agentStartedAt: new Date(), liveSession: live !== null })
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.status, "starting")))
    .returning({ id: agentRuns.id });
  if (!stillOurs) {
    ctx.running.delete(runId);
    ctx.liveInputs.delete(runId);
    liveSession?.dispose();
    liveChannel?.end();
    console.warn(`run ${runId} was closed while its sandbox was being prepared, so its agent is not started`);
    return;
  }
  emitBoard("running");
  try {
    result = await runAgent({
      adapter,
      argv,
      exec: () =>
        taggedSandboxExec(driver.exec(handle, argv, {
          cwd: workdir,
          env: execEnv,
          sessionKey: runId,
          ...(executionSandbox ? { onExecution: (identity: import("@bento/sandbox").SandboxExecutionIdentity) => recordSandboxExecution(ctx, runId, executionSandbox!, identity) } : {}),
          timeoutMs: ctx.env.BENTO_RUN_TIMEOUT_MIN * 60 * 1000,
          signal: controller.signal,
          ...(liveChannel ? { stdin: liveChannel } : {}),
        })),
      // Straight to the bus, no row: the transcript gets the finished
      // message; open streams get the typing.
      onDelta: (delta) => ctx.bus.emitRunDelta(runId, delta),
      ...(wire && liveChannel ? { readLine: (line: string) => readLiveLine(ctx, runId, wire, liveChannel, line, () => liveSession) } : {}),
      onEvent: recordingRun(async (event, cursor) => {
        // A draining process only consumes: its successor has the run.
        // So does one whose run another server adopted.
        if (yielded(ctx, runId)) return;
        if (!agentReported) {
          agentReported = true;
          if (announcesLaunchOnFirstEvent(adapter)) {
            reportAgentUp();
            await saySystem("Agent started.", { step: true });
          }
        }
        /**
         * The session id is known the moment the CLI announces itself,
         * but it used to reach the run row only at the very end, from
         * the result event. A run that died without one (crash, kill,
         * restart) left the column null, and the conversation it
         * carried became unreachable even though the id sat in the
         * transcript the whole time. Written once, as soon as heard.
         */
        if (!sessionRecorded && event.type === "init" && event.sessionId) {
          sessionRecorded = true;
          await ctx.db.update(agentRuns).set({ cliSessionId: event.sessionId }).where(eq(agentRuns.id, runId));
        }
        await appendRunEvent(ctx, runId, withDockerCursor(withTrustedCost(profile.cli, profile.model, event), cursor));
        if (event.type === "result") {
          lastTurnInterrupted = event.interrupted === true;
          // A completed turn confirms every message this run was
          // carrying; only then are new arrivals fed in.
          await confirmDelivered(ctx.db, runId);
          if (subject.kind === "swarm") await confirmSwarmMessagesDelivered(ctx.db, runId);
          await onTurnFinished(event.ok, event.interrupted === true);
        }
        // The board shows what the agent last said, so a wall of
        // running cards reads as work rather than as spinners. Only
        // spoken lines: tool starts and stops are ticker noise.
        const spoken = runOutputPreview(event);
        if (spoken) subject.emitOutput(spoken);
      }),
    });
  } catch (err) {
    ctx.running.delete(runId);
    ctx.liveInputs.delete(runId);
    liveSession?.dispose();
    endStdinUnlessDisowned(ctx, runId, liveChannel);
    await closeQuestions(ctx, runId, liveSession);
    // A draining process does not end runs: the agent is still working
    // in the sandbox and the next boot reattaches to it. Whatever threw
    // here is this process's shutdown seen from inside the loop. A run
    // another server adopted is that server's to end.
    if (yielded(ctx, runId)) return;
    // A cancelled run is not a failure: the user asked for it to stop.
    if (controller.signal.aborted) {
      await markCancelled(ctx, runId);
      emitBoard("cancelled");
      return;
    }
    reportExecFailure(ctx, runId, subject, err);
    await finishRun(ctx, runId, { ok: false, error: execFailureReason(ctx, err), fault: execFailureFault(err) }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }
  ctx.running.delete(runId);
  ctx.liveInputs.delete(runId);
  liveSession?.dispose();
  endStdinUnlessDisowned(ctx, runId, liveChannel);
  await closeQuestions(ctx, runId, liveSession);

  if (yielded(ctx, runId)) return;
  if (controller.signal.aborted) {
    await markCancelled(ctx, runId);
    emitBoard("cancelled");
    return;
  }

  await settleAgentResult(ctx, {
    driver,
    runId,
    subject,
    repoRows,
    prepared,
    handle,
    branch,
    publisher,
    argv,
    result,
    emitBoard,
    endedInterrupted: lastTurnInterrupted,
  });
}

/** The rows a run settlement needs, shared by first runs and resumes. */
interface RunSettlement {
  driver: SandboxDriver;
  runId: string;
  /** Which board this run belongs to, and everything that follows. */
  subject: RunSubject;
  repoRows: (typeof repositories.$inferSelect)[];
  prepared: PreparedRepository[];
  handle: SandboxHandle;
  branch: string;
  publisher: Awaited<ReturnType<typeof githubConnectionFor>>;
  argv: string[];
  /** What runAgent returned: the events the agent produced, and whether the sandbox never started it. */
  result: { outcome: RunOutcome; exitCode: number; events: readonly unknown[]; neverStarted?: "refused" | "gone" | undefined };
  emitBoard: (status: string) => void;
  /** The last turn was one a person interrupted, and nothing came after it. */
  endedInterrupted: boolean;
}

/**
 * The two pool failures whose fix its own words cannot name.
 *
 * pool prints one JSON line for a fatal error, relaying the endpoint's
 * status and message and nothing else. Captured from pool 1.0.16: a
 * refused Poolside Platform key reads "403 Forbidden: please check the
 * api-key you provided", the same thing from an OpenAI compatible
 * endpoint reads "401 Unauthorized: Incorrect API key provided", and a
 * model the endpoint does not serve reads "404 Not Found: The model
 * `laguna-xl-9` does not exist". Each is accurate and none of them says
 * which screen in Bento holds the thing that is wrong.
 *
 * Two answers rather than one, deliberately: "no key is configured" and
 * "the key you configured is refused" have different fixes, and a
 * single auth sentence hides the case where everything looks set up.
 */
/**
 * Points at the screen that actually holds the missing key. Team used
 * to, then keys moved under Agents, and the old sentence sent people
 * to a page that only links onward.
 */
export function missingRequiredEnvMessage(opts: {
  missing: string[];
  toolName: string;
  cli: string;
  mode: "local" | "multi";
  onOllama: boolean;
  sharing: boolean;
  canShareLogin: boolean;
}): string {
  const where = opts.onOllama
    ? opts.mode === "multi"
      ? "Add it under Agents, Model provider keys, or save an Ollama base URL naming an Ollama server you run. Then re-run the agent."
      : "Save it under Agents, then Ollama, or save an Ollama base URL naming an Ollama server you run. Then run again."
    : opts.mode === "multi"
      ? "Add it under Agents, Model provider keys. Then re-run the agent."
      : opts.sharing
        ? `Login sharing is on, but this machine has no ${opts.cli} login to share. Sign in with the tool in a terminal, or save an API key with bento setup. Then run again.`
        : opts.canShareLogin
          ? "Save it with bento setup in a terminal, or open Settings, then Share agent logins, and turn on sharing. Then run again."
          : "Save it with bento setup in a terminal, then run again.";
  return `No ${opts.missing.join(", ")} is configured, so ${opts.toolName} cannot start. ${where}`;
}

export function poolFailureAdvice(error: string): string | null {
  if (/no auth token provided|api-key you provided|incorrect api key|invalid_api_key/i.test(error)) {
    return "Poolside rejected the saved key. Replace POOLSIDE_API_KEY under Model provider keys, then run again. Keys revoked in the Poolside console fail this way.";
  }
  if (/does not exist|model_not_found|unknown model|no such model/i.test(error)) {
    const named = /model [`'"]?([\w./:-]+)/i.exec(error)?.[1];
    return named
      ? `pool could not run the model ${named}. Change the model on this agent under Agents, then run again.`
      : "pool could not run this agent's model. Change it under Agents, then run again.";
  }
  return null;
}

/**
 * Turns Muse Code's auth and model failures into the next action in Bento.
 */
export function museFailureAdvice(error: string): string | null {
  if (/invalid api key|incorrect api key|unauthorized|authentication|no api key|META_API_KEY/i.test(error)) {
    return "Meta rejected the saved key. Replace META_API_KEY under Model provider keys, then run again. Keys revoked in the Meta AI console fail this way.";
  }
  if (/does not exist|model_not_found|unknown model|no such model|not found/i.test(error) && /model/i.test(error)) {
    const named = /model [`'"]?([\w./:-]+)/i.exec(error)?.[1];
    return named
      ? `Muse Code could not run the model ${named}. Change the model on this agent under Agents, then run again.`
      : "Muse Code could not run this agent's model. Change it under Agents, then run again.";
  }
  return null;
}

/**
 * Text-mode adapters emit their only event when the process exits, so a
 * "Agent started." line on that event reads as a stall that
 * resolved instantly. Streamed CLIs still get the line on first output.
 */
export function announcesLaunchOnFirstEvent(adapter: { stdoutMode?: string }): boolean {
  return adapter.stdoutMode !== "text";
}

/**
 * Turns dsh's preview-grade failures into the next action in Bento.
 *
 * Auth and model matches require the `dsh:` prefix headless Harness
 * prints (`dsh: ${code}: ${message}` or `dsh: ${error.message}`). A
 * tool's own output mentioning 401 must not be blamed on the saved key.
 */
export function dshFailureAdvice(error: string): string | null {
  if (/dsh:.*(?:401|unauthorized|invalid api key|authentication failed|rejected the api key)/i.test(error)) {
    return "DeepSeek rejected the saved key. Replace DEEPSEEK_API_KEY under Model provider keys, then run again. Keys revoked in the DeepSeek console fail this way.";
  }
  if (/dsh:.*model.{0,80}(does not exist|not found|unavailable|unsupported)/i.test(error)) {
    const named = /model\s+[`'"]?([\w./:-]+)/i.exec(error)?.[1];
    return named
      ? `DeepSeek Harness could not run the model ${named}. Change the model on this agent under Agents, then run again.`
      : "DeepSeek Harness could not run this agent's model. Change it under Agents, then run again.";
  }
  if (/node.{0,80}(22\.19|unsupported|too old)|requires node/i.test(error)) {
    return "DeepSeek Harness needs Node 22.19 or newer, and this sandbox has an older one, so it never started. A rebuilt sandbox installs the right one.";
  }
  if (/EACCES|permission denied|profile initialization|cordis\.patch|dsh-home/i.test(error)) {
    return "DeepSeek Harness could not create its profile directory, so it never started. This is usually a read only home directory in the sandbox.";
  }
  if (/finished without readable output/i.test(error)) {
    return "DeepSeek Harness finished, but Bento could not read what it printed. This tool is a developer preview and changes its output without notice. Update Bento, and report it if you are already current.";
  }
  return null;
}

/**
 * Per-tool next steps for a failure the CLI already named. A new
 * harness that needs its own sentence is one entry here, used by both
 * the hosted settle path and runner-reported errors.
 */
const TOOL_FAILURE_ADVICE: Record<string, (error: string) => string | null> = {
  pool: poolFailureAdvice,
  dsh: dshFailureAdvice,
  muse: museFailureAdvice,
};

function toolFailureAdvice(cli: string | undefined, error: string): string | null {
  if (!cli) return null;
  return TOOL_FAILURE_ADVICE[cli]?.(error) ?? null;
}

/**
 * Runner-executed failures skip settleAgentResult, so they never pick
 * up tool-specific advice on their own. Same sentences, same place the
 * hosted board reads the error from, for every runner client.
 */
export function runnerReportedError(
  cli: string | undefined,
  error: string | undefined,
  model?: string,
): string | null {
  const base = error ?? null;
  if (!base) return null;
  const advice = toolFailureAdvice(cli, base);
  if (advice) return `${base} ${advice}`;
  return withProviderOutageAdvice(base, { cli, model });
}

export function mergeAgentExecEnv(
  toolEnv: Record<string, string>,
  agentEnv: Record<string, string>,
  authEnv: Record<string, string>,
  identityEnv: Record<string, string>,
): Record<string, string> {
  return { ...toolEnv, ...agentEnv, ...authEnv, ...identityEnv };
}

/** What the transcript says when an interrupted run closes with nobody having written. */
export const STOPPED_AFTER_INTERRUPT_MESSAGE = "Session paused. Your next message will resume it.";

/** Whether Stop may interrupt this run's turn: a card's stage run. */
function interruptible(subject: RunSubject): boolean {
  return subject.kind === "pipeline" && subject.run.role === "stage";
}

/**
 * What Stop does on a live run: interrupt the turn, never end the run.
 * The one exception is a turn the protocol cannot name (a Codex or pi
 * turn that started before this process attached to the run): the
 * work would carry on with no way to stop it, so the run is stopped
 * instead, keeping its session for the next message. An agent already
 * waiting has nothing to stop.
 */
function interruptOrStop(ctx: AppContext, runId: string, session: LiveConversationHandle): () => InterruptOutcome {
  return () => {
    const tried = session.tryInterrupt();
    if (tried !== "unnamed") return tried;
    void (async () => {
      await appendRunEvent(ctx, runId, {
        type: "message",
        role: "system",
        text: "Couldn't interrupt this turn, so the run was stopped. Your next message will resume the session.",
      });
      requestRunAbort(ctx, runId);
      await markCancelled(ctx, runId);
    })().catch((err: unknown) => {
      console.warn(`could not stop run ${runId} after an interrupt that could not land:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "run_interrupt" });
    });
    return "stopped";
  };
}

/**
 * Everything that happens after the agent process ends: naming the
 * failure, publishing branches, and writing the terminal state. Shared
 * by executeRun and by resumeInterruptedRun, so a run that finished
 * under a different server process than it started under still ends
 * exactly the way a normal run does.
 */
async function settleAgentResult(ctx: AppContext, settlement: RunSettlement): Promise<void> {
  const { driver, runId, subject, repoRows, prepared, handle, branch, publisher, argv, result, emitBoard } = settlement;
  // A push a finished turn started holds the branch's lease; the run's
  // own publish below takes it after, never beside it.
  await settleTurnPushes(runId);
  const { profile } = subject;
  const runRole = subject.run.role;
  const saySystem = (text: string) =>
    appendRunEvent(ctx, runId, { type: "message", role: "system", text });
  const { exitCode } = result;
  /**
   * A card's run whose last turn a person interrupted, and which then
   * ended cleanly because nobody wrote within the idle window: stopped,
   * not failed. Everything a finished run does still happens (its cost
   * and tokens are recorded, its artifacts captured, its branch
   * published), because the turns before the interrupt did real work.
   * Only the ending differs: the person stopped the work on purpose, so
   * the card neither fails nor advances. The session id was recorded as
   * the CLI announced it, so the next message continues the same
   * session, and the sandbox is kept for it as after any run.
   */
  const stopped = settlement.endedInterrupted && exitCode === 0 && subject.kind === "pipeline";
  // Claude Code prices an Ollama model as a Claude one, so that figure is
  // not recorded. See trustedCostUsd.
  const { costUsd: reportedCost, ...reportedOutcome } = result.outcome;
  const cost = trustedCostUsd(profile.cli, profile.model, reportedCost);
  const outcome: RunOutcome = cost === undefined ? reportedOutcome : { ...reportedOutcome, costUsd: cost };
  if (!outcome.ok && !stopped) {
    /**
     * A resume against a conversation the sandbox no longer holds
     * (recreated machine, cleared CLI state) fails instantly, and the
     * failing result echoes the dead session id back. Left alone, that
     * id gets re-persisted, the next run resumes it again, and the card
     * fails forever: three identical runs on one card is how this was
     * found. The dead id is wiped and a fresh run with the same prompt
     * starts in its place. Bounded by construction: the retry carries
     * no session id, so it cannot fail this way again.
     */
    const [reread] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    // The same run this call is finishing, read back for its session.
    // The automatic retry below is the card's: a swarm's failed run is
    // the coordinator's to decide about, and starting a replacement
    // from here would be a second opinion about the plan.
    const runRow = reread && subject.kind === "pipeline" ? asPipelineRun(reread) : undefined;
    const deadSession =
      Boolean(runRow?.cliSessionId) && /No conversation found with session ID/i.test(outcome.error ?? "");
    if (deadSession) {
      await ctx.db.update(agentRuns).set({ cliSessionId: null }).where(eq(agentRuns.id, runId));
      const { sessionId: _dead, ...rest } = outcome;
      await finishRun(
        ctx,
        runId,
        {
          ...rest,
          error: `${outcome.error}. The sandbox no longer holds this conversation, so it cannot be resumed. A fresh run with the same instructions starts now.`,
        },
        exitCode,
      );
      emitBoard("failed");
      await saySystem(
        "The sandbox no longer holds this conversation, so it cannot be resumed. A fresh run with the same instructions starts now.",
      );
      if (runRow && subject.kind === "pipeline") {
        const feature = subject.feature;
        // Through the one door every run start uses. Busy means the
        // queued-message delivery in finishRun already started the
        // continuation, which is the same fresh session this would be.
        const next = await startRunIfIdle(ctx.db, {
          type: "pipeline" as const,
          featureId: feature.id,
          stageId: runRow.stageId,
          agentProfileId: runRow.agentProfileId,
          prompt: runRow.prompt,
          executor: runRow.executor,
          startedBy: runRow.startedBy,
          personalAccountId: runRow.personalAccountId,
          personalCredentialIds: runRow.personalCredentialIds,
        }, ctx.entitlements, ctx.analytics, undefined, ctx.env.BENTO_MODE);
        if (next !== "busy" && next !== "gone" && !("outOfCompute" in next)) {
          ctx.bus.emitBoardEvent({
            type: "run_updated",
            projectId: feature.projectId,
            featureId: feature.id,
            runId: next.id,
            status: "queued",
          });
          if (runRow.executor === "server") await enqueueRun(ctx, next.id);
          return;
        }
      }
      await subject.settle(ctx);
      return;
    }
    /**
     * A sandbox that never ran the agent is the sandbox's failure, not
     * the agent's, and it reaches here looking like the agent's: the
     * driver reports a refused exec connection in the stream's tail and
     * ends with exit code -1, so the outcome is "no terminal event" plus
     * that tail. Before this was told apart, a swarm planner whose exec
     * upgrade Fly refused failed twice as a billed agent failure with
     * nothing in error tracking, because only provisioning failures
     * were captured. The driver says so on the exit itself
     * (neverStarted), so nothing the agent printed can claim it. The
     * driver's words go to the log and to error tracking; the run record
     * gets one sentence the person can act on, which the coordinator's
     * restart rules read.
     */
    const neverStarted = result.neverStarted;
    if (neverStarted) {
      console.error(`the sandbox did not start the agent for run ${runId}:`, outcome.error);
      ctx.analytics?.captureException(new Error(outcome.error), subject.run.startedBy, subject.organizationId, {
        run_id: runId,
        ...runOwnerProperties(subject.sandboxOwner),
        source: "sandbox_exec",
        provider: handle.provider,
        sandbox: neverStarted,
      });
      // The advice is the difference: a machine that refused the start
      // is still there for the next try, a machine that is gone is not.
      await finishRun(
        ctx,
        runId,
        {
          ...outcome,
          error:
            neverStarted === "gone"
              ? `${SANDBOX_GONE_AGENT_PREFIX}, so ${profile.cli} never ran. Run again to provision a new sandbox.`
              : `${SANDBOX_REFUSED_AGENT_PREFIX}, so ${profile.cli} never ran. Run again to try a new connection.`,
          fault: "sandbox",
        },
        exitCode,
      );
      emitBoard("failed");
      await subject.settle(ctx);
      return;
    }
    // The error's tail is the agent's own output, so the words alone
    // could be printed to get a run for free: the provider must also
    // say the machine is down. A lookup that fails confirms nothing.
    if ((outcome.error ?? "").includes(SANDBOX_STOPPED_MESSAGE) && (await sandboxConfirmedDown(driver, handle))) {
      console.error(`the sandbox of run ${runId} stopped under its agent:`, outcome.error);
      await finishRun(ctx, runId, { ...outcome, error: SANDBOX_STOPPED_RUN_ERROR, fault: "sandbox" }, exitCode);
      emitBoard("failed");
      await subject.settle(ctx);
      return;
    }
    /**
     * The run limit stops the CLI mid-turn, so it never reports a
     * result, and the error is "stopped before reporting a result" plus
     * whatever the stream said last. The drivers name the stop in that
     * tail (execTimeoutMessage); a thrown timeout already gets this
     * sentence from execFailureReason.
     */
    const timedOut = isExecTimeout(outcome.error ?? "");
    // A revoked login has exactly one fix, so the failure names it.
    // Keychain-copied tokens die whenever Claude Code rotates its
    // session, which makes this the most common auth failure.
    const authDead = /401|revoked|authentication_error|OAuth token/i.test(outcome.error ?? "");
    /**
     * A sandbox that could not install this CLI fails at spawn, and the
     * sandbox runtime says so in its own words ("executable file
     * `opencode` not found in $PATH"), which reads as a broken command
     * rather than a missing install. Named here, with what happens
     * next: provisioning retries the install on every run, so running
     * again is usually the whole fix.
     *
     * Only for a process that never produced a single event, because an
     * agent that worked and then exited 127 (its last shell command was
     * missing) did run. Matched on the runtimes' own phrasing and on 127,
     * the exit status a shell reserves for it, rather than on "not
     * found" anywhere in the error: an agent that cannot resume a
     * session says that too. Waived only on the exit status: the phrase
     * is text, and text is not what decides a bill.
     */
    const agentSilent = result.events.length === 0;
    const toolMissing =
      agentSilent && (exitCode === 127 || /executable file[^\n]*not found/i.test(outcome.error ?? ""));
    const toolAdvice = toolFailureAdvice(profile.cli, outcome.error ?? "");
    const providerAdvice = toolAdvice
      ? `${outcome.error} ${toolAdvice}`
      : withProviderOutageAdvice(outcome.error ?? "", { cli: profile.cli, model: profile.model });
    const enriched = timedOut
      ? { ...outcome, error: runLimitReason(ctx) }
      : authDead && profile.cli === "claude-code"
        ? {
            ...outcome,
            error: `${outcome.error} The Claude login is no longer valid: mint a fresh token with claude setup-token and save it under Agents (Claude subscription token), then run again.`,
          }
        : toolMissing
          ? {
              ...outcome,
              error: missingToolMessage(driver.provider, argv[0] ?? profile.cli, profile.cli),
              // Provisioning installs the CLI, so a sandbox without it
              // is the sandbox's failure, not the agent's.
              ...(exitCode === 127 ? { fault: "sandbox" as const } : {}),
            }
          : providerAdvice !== (outcome.error ?? "")
            ? { ...outcome, error: providerAdvice }
            : outcome;
    await finishRun(ctx, runId, enriched, exitCode);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }

  // What the agent produced for people (the stage write-up, mockups,
  // screenshots) comes out of the sandbox now, while the sandbox is
  // certainly still there. Before the gate evaluates, so an approver
  // reading the card sees the artifacts the decision is about.
  await captureRunArtifacts(ctx, {
    driver: settlement.driver,
    runId,
    organizationId: subject.organizationId,
    // Where the files are filed. A card's artifacts hang off the card
    // and record the stage that made them; a swarm's hang off the swarm
    // and record the node, in the same columns. See run_artifacts.
    ...(subject.kind === "pipeline"
      ? {
          owner: { featureId: subject.feature.id },
          // A session's runs name the first stage only because every
          // card run must name one; its files are the session's.
          ...(isSessionCard(subject.feature)
            ? { stageSlug: "session", stageName: "Session" }
            : { stageSlug: subject.stage.slug, stageName: subject.stage.name }),
        }
      : {
          owner: { swarmId: subject.swarm.id, swarmTaskId: subject.task?.id ?? null },
          stageSlug: subject.task ? "task" : subject.run.role,
          stageName: subject.task?.title ?? subject.swarm.title,
        }),
    handle,
    repositories: repoRows.map((row) => ({
      name: row.name,
      mountPath: repositoryPathIn(handle.workdir, row.name),
    })),
    say: saySystem,
  });

  /**
   * Publishing is the card's, and only the card's.
   *
   * A swarm does not push a leaf's branch anywhere: its work goes onto
   * the swarm's own branch through the merge queue, one branch at a
   * time, and that queue is the only thing allowed to write there. A
   * worker that pushed on its own would be racing every other worker
   * for the same ref, which is the whole condition the queue exists to
   * remove.
   */
  if (subject.kind === "pipeline") {
    const { feature, stage } = subject;
    // The agent commits; the server pushes, but only when this stage
    // asked for it: Create a pull request is a per stage choice, so an
    // investigation stage that commits nothing stays off GitHub while the
    // implementation stage publishes. Publishing before the gate is
    // evaluated means a checks_pass or pr_comments_resolved criterion has
    // pull requests to read on the very first evaluation rather than
    // failing once and passing on a later sweep.
    // A rebase run publishes whatever the stage says: the whole point of
    // resolving conflicts is putting the rebased branch back on the pull
    // request, and the resolve route already confirmed one exists. The
    // wording is picked once here so the two notes below cannot drift
    // apart and describe two different runs.
    // A session in the backlog publishes only when its person asks
    // (the card's Pull requests panel): the stage its runs name is
    // bookkeeping, and its Create a pull request setting is not theirs.
    const mustPublish = runRole === "rebase" || (stage.createPr && !isSessionCard(feature));
    const wording =
      runRole === "rebase"
        ? {
            noConnection:
              "The conflicts were resolved in the sandbox, but no GitHub connection is configured, so the rebased branch was not pushed. Save a GitHub token under Settings, GitHub, or install the GitHub App, then use Create PR to publish.",
            noCommits: "The rebase left the branch with no commits beyond the base branch, so there was nothing to push.",
          }
        : {
            noConnection:
              "This stage is set to create a pull request, but no GitHub connection is configured. Save a GitHub token under Settings, GitHub, or install the GitHub App, then run again.",
            noCommits:
              "This stage is set to create a pull request, but the run left no commits on the branch, so there is nothing to publish yet.",
          };
    const publishNotes: string[] = [];
    if (mustPublish && !publisher) {
      publishNotes.push(wording.noConnection);
    }
    if (mustPublish && publisher) {
      const includeStageNotes = await shouldIncludeStageNotes(ctx, feature.organizationId);
      const publishables = publishableRepositories({ repoRows, prepared, handle, driver: settlement.driver });
      const { published, failures, notesOnly } = await publishFeatureBranches(ctx.db, publisher, {
        featureId: feature.id,
        featureTitle: feature.title,
        branch,
        repositories: publishables,
      }, { includeStageNotes });
      const [runRow] = await ctx.db
        .select({ startedBy: agentRuns.startedBy })
        .from(agentRuns)
        .where(eq(agentRuns.id, runId))
        .limit(1);
      const recovery = await recoverAncestryPublishFailures(
        ctx,
        ctx.db,
        feature,
        failures,
        failures.map((f) => ({
          name: f.name,
          defaultBranch: publishables.find((r) => r.name === f.name)?.defaultBranch ?? "main",
        })),
        {
          publisher,
          branch,
          repositories: publishables,
          includeStageNotes,
        },
        runRow?.startedBy ?? "system",
      );
      // What the agent asked the pull request to say, now that there is
      // one to say it on. After the push and the open, so a description
      // set during the run lands on the pull request this run created.
      const allPublished = [...published, ...recovery.draftPublished];
      if (allPublished.length > 0) {
        await applyPendingPullRequestUpdates(ctx.db, publisher, {
          featureId: feature.id,
          branch,
          targets: allPublished,
          say: saySystem,
        });
      }
      publishNotes.push(
        ...published.map((pr) => `Opened pull request #${pr.prNumber} in ${pr.repoUrl}: ${pr.url}`),
        ...recovery.draftPublished.map(
          (pr) =>
            `Opened draft pull request #${pr.prNumber} in ${pr.repoUrl}: ${pr.url}. The branch may have merge conflicts until it is rebased.`,
        ),
        ...(recovery.rebaseRun
          ? [
              "The branch is behind the base branch. A rebase run was started; the pull request will publish when it finishes.",
            ]
          : [
              ...failures
                .filter((f) => !recovery.draftPublished.some((p) => p.name === f.name))
                .map((f) => `Could not publish ${f.name}: ${f.reason}`),
              ...recovery.draftFailures.map((f) => `Could not publish ${f.name}: ${f.reason}`),
            ]),
      );
      if (published.length === 0 && failures.length === 0 && recovery.draftPublished.length === 0) {
        publishNotes.push(
          notesOnly.length > 0 && runRole !== "rebase"
            ? "This stage is set to create a pull request, but it only changed its own write-up, which stays out of the pull request, so there was nothing to publish yet. The pull request opens when a stage commits code."
            : wording.noCommits,
        );
      }
    }
    // A card that already has a pull request gets its new commits on it,
    // whatever opened it (Create PR on a session, or an earlier stage):
    // the person chose to publish this branch when it opened.
    if (!mustPublish && runRole === "stage") {
      await pushToOpenPullRequests(ctx, {
        feature,
        publisher,
        branch,
        repoRows,
        prepared,
        handle,
        driver: settlement.driver,
        say: saySystem,
      }).catch((err: unknown) => {
        console.warn(`could not push run ${runId}'s commits to its pull request:`, err);
        ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "run_push" });
      });
    }
    // Written into the transcript so the outcome is visible where the
    // run is read, rather than only in the server's own log.
    for (const note of publishNotes) await saySystem(note);
  }

  // Publication notes are part of the run transcript. Persist and emit
  // all of them before announcing the terminal state, otherwise an SSE
  // client closes on run_done and misses the final notes.
  if (stopped) {
    await saySystem(STOPPED_AFTER_INTERRUPT_MESSAGE);
    await finishRun(ctx, runId, outcome, exitCode, { stopped: true });
    emitBoard("cancelled");
    // Not settled: the gate would read a finished run as the stage's
    // work being done, and the person stopped it before that.
    return;
  }
  await finishRun(ctx, runId, outcome, exitCode);
  emitBoard("succeeded");

  // A finished run is the main trigger for re-reading the board it
  // belongs to: the card's gate, or the swarm's reconciler.
  await subject.settle(ctx);
}

function runLimitReason(ctx: AppContext): string {
  return `The agent hit the ${ctx.env.BENTO_RUN_TIMEOUT_MIN} minute run limit and was stopped. Send it a message to continue where it left off.`;
}

/**
 * The two common exec failures get sentences; anything else keeps the
 * raw error, which is at least honest about being unexpected.
 */
/**
 * A failure thrown by the sandbox driver's own stream, as opposed to
 * one thrown by what consumes it.
 *
 * runAgent awaits the transcript writes between chunks, so a database
 * failure twenty minutes into a run rejects through the same catch as
 * a driver that could not reach Docker. The two are different
 * incidents with different owners, and labelling both as the exec
 * failing would send whoever reads error tracking after the sandbox
 * during a database outage. The driver's rejections are tagged here,
 * on the way in, so the catch can tell them apart.
 */
class SandboxExecError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = cause instanceof Error ? cause.name : "Error";
  }
}

/**
 * What this server's own handling of an agent event threw: the
 * transcript write, the session id, the delivery confirmations. Tagged
 * where runAgent calls back in, like SandboxExecError on the driver's
 * side, so the catch can name it Bento's without guessing.
 */
class RunRecordingError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = cause instanceof Error ? cause.name : "Error";
  }
}

function recordingRun<A extends unknown[]>(handler: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  return async (...args) => {
    try {
      await handler(...args);
    } catch (err) {
      throw new RunRecordingError(err);
    }
  };
}

async function* taggedSandboxExec(chunks: AsyncIterable<ExecChunk>): AsyncIterable<ExecChunk> {
  try {
    for await (const chunk of chunks) yield chunk;
  } catch (err) {
    throw new SandboxExecError(err);
  }
}

/**
 * A rejection out of runAgent goes to error tracking before the run is
 * closed, labelled by what threw: the driver (the agent never ran, or
 * its stream broke) or the consumer (the agent ran, and recording it
 * failed). Until this was here neither reached error tracking, because
 * the run was closed as failed and nothing else looked. A run limit is
 * the one exception: that stop was ours.
 */
function reportExecFailure(ctx: AppContext, runId: string, subject: RunSubject, err: unknown): void {
  if (isExecTimeout(String(err))) return;
  const source =
    err instanceof SandboxExecError ? "agent_exec" : err instanceof RunRecordingError ? "run_recording" : "agent_run";
  const what = { agent_exec: "exec", run_recording: "recording the run", agent_run: "the agent run" }[source];
  console.error(`${what} failed for run ${runId}:`, err);
  ctx.analytics?.captureException(err, subject.run.startedBy, subject.organizationId, {
    run_id: runId,
    ...runOwnerProperties(subject.sandboxOwner),
    source,
  });
}

/**
 * Whose fault a rejection out of runAgent is, read from what threw. The
 * driver's stream breaking (SandboxExecError) is the sandbox's, and this
 * server failing to record an event (RunRecordingError) is Bento's.
 * Anything else, the run limit included, is billed like any failure
 * nobody classified.
 */
function execFailureFault(err: unknown): RunFault | undefined {
  if (isExecTimeout(String(err))) return undefined;
  if (err instanceof SandboxExecError) return "sandbox";
  if (err instanceof RunRecordingError) return "bento";
  return undefined;
}

function execFailureReason(ctx: AppContext, err: unknown): string {
  return isExecTimeout(String(err))
    ? runLimitReason(ctx)
    : /ENOENT.*docker\.sock|connect.*docker\.sock/i.test(String(err))
      ? "Docker is not reachable from the server. Check that Docker is running, then run again."
      : err instanceof SandboxExecError
        ? `exec failed: ${String(err)}`
        : err instanceof RunRecordingError
          ? `the server failed while recording the run: ${String(err)}`
          : `the agent run failed: ${String(err)}`;
}

/**
 * Builds the agent's command line and, for live adapters, the stdin
 * channel that carries the conversation. Shared by first runs and
 * resumes so a resume reconstructs exactly the argv the session was
 * started with; the opening prompt is only written into the channel on
 * a first run, because a resumed process consumed it in its first life
 * and re-sending it would replay the whole task as a new user turn.
 */
/**
 * How far short of the run limit a live hold may reach. A hold that
 * would still be waiting when the limit kills the process ends the run
 * as timed out and, for a planner, requeues everything it was told; a
 * minute leaves the CLI room to answer end of input and exit.
 */
const HOLD_MARGIN_MS = 60_000;

/**
 * Who a run on a live adapter is talking to, or null for a run nobody
 * can message. A card's agent talks through its feature; a swarm's
 * planner and workers through the swarm's thread (swarm/live.ts).
 */
async function liveConversationFor(
  ctx: AppContext,
  subject: RunSubject,
  /** The driver the agent runs in, which decides how long a hold may last. */
  driver: Pick<SandboxDriver, "provider">,
): Promise<LiveConversation | null> {
  if (subject.kind === "pipeline") {
    return cardConversation(ctx, {
      featureId: subject.feature.id,
      runId: subject.run.id,
      role: subject.run.role,
      gateType: subject.stage.gateType,
      session: isSessionCard(subject.feature),
      idleSec: liveIdleSeconds({ configured: ctx.env.BENTO_LIVE_IDLE_SEC, provider: driver.provider }),
    });
  }
  return swarmLiveConversation(ctx, subject, driver.provider);
}

/**
 * A card stage run's conversation, with its commits pushed to the
 * card's open pull requests each time a turn ends (see
 * pull-request-follow-up.ts). Swarm runs, judges and rebases are left
 * as they are: a swarm publishes through its merge queue, and the
 * other two publish, or do not, as their run ends.
 */
function withTurnPush(
  ctx: AppContext,
  runId: string,
  subject: RunSubject,
  conversation: LiveConversation | null,
  target: Omit<CardPublishTarget, "feature">,
): LiveConversation | null {
  if (!conversation || subject.kind !== "pipeline" || subject.run.role !== "stage") return conversation;
  return pushAfterEachTurn(ctx, runId, conversation, { ...target, feature: subject.feature });
}

async function buildRunCommand(
  ctx: AppContext,
  input: {
    driver: SandboxDriver;
    subject: RunSubject;
    adapter: AgentAdapter;
    prepared: PreparedRepository[];
    handle: SandboxHandle;
    sendInitialPrompt: boolean;
    setupWarning?: string | null;
    /** Gateway flags for the org's MCP servers, after the profile args. */
    mcpArgs?: string[];
    /**
     * The run's resolved credentials, for adapters that pass a stored
     * value on under another name. Absent on reattach, where the live
     * process already carries its environment and only argv[0] is read.
     */
    credentials?: Record<string, string>;
    customProvider?: CustomProviderSelection;
    /**
     * Whether Bento's own tools reached the sandbox. The prompt only
     * mentions splitting a card when the tool that does it is there.
     */
    cardTools?: boolean;
  },
): Promise<{
  argv: string[];
  live: LiveSession | null;
  liveChannel: LineChannel | null;
  /** The live process's side of its protocol; null for a one-shot command. */
  wire: LiveWire | null;
  workdir: string;
  /** Environment this tool takes instead of flags, per run. */
  toolEnv: Record<string, string>;
  /** Files the tool reads settings from, written before it starts. */
  files: McpFile[];
}> {
  const { driver, subject, adapter, prepared, handle } = input;
  const { run, profile, repoRows } = subject;
  // Paths inside the sandbox depend on the driver: a container mounts
  // the workspace at /workspace, the local driver uses the host path.
  const mounted = prepared.map((repo) => {
    const row = repoRows.find((r) => r.name === repo.name);
    return {
      name: repo.name,
      mountPath: repositoryPathIn(handle.workdir, repo.name),
      testCommand: resolveRepositoryCommands(row ?? {}).testCommand,
    };
  });
  // With one repository the agent starts inside it, which is what a
  // single repo project expects. With several, it starts at the
  // workspace root so every checkout is visible; the prompt lists them.
  const workdir = mounted.length === 1 ? mounted[0]!.mountPath : handle.workdir;

  /**
   * The role's own prompt. A card's agent is told its stage and what
   * the stages before it wrote; a swarm's planner is told the goal and
   * that the plan is made through tools. Both are built here, from the
   * subject, so the argv below is assembled once.
   */
  /*
   * A swarm's plan sources, copied into this run's workspace before
   * its prompt is built, so the prompt can say where each one is. A
   * PDF's layout and an image reach an agent no other way; the text
   * ones are there too for an agent that would rather grep them.
   * Every role whose prompt reads the plan: a worker's leaf may point
   * at a mockup, and the judge may want the plan it is checking
   * against. Not the resolver, whose job is one merge conflict and
   * whose prompt never mentions the plan.
   */
  const planSources =
    subject.kind === "swarm" && subject.run.role !== "resolver" ? await planSourcesInWorkspace(ctx, driver, handle, subject.swarm.id) : [];
  const rolePrompt = await buildSubjectPrompt(ctx, subject, mounted, handle, input.cardTools ?? false, planSources);
  const resume = Boolean(run.cliSessionId) && !forgetsBetweenRuns(profile.cli);
  // Only ordinary work compacts: judge and rebase prompts are complete
  // instructions on their own, and agentRunPrompt ignores a compacted
  // history for both, so computing one would be work thrown away.
  const compacted =
    subject.kind === "pipeline" && run.prompt && run.role === "stage" && !resume
      ? await compactedConversation(ctx.db, subject.feature.id, run.id)
      : "";
  const basePrompt = agentRunPrompt({
    cli: profile.cli,
    followUp: run.prompt,
    stagePrompt: rolePrompt,
    resume,
    compacted,
    role: run.role,
    // A session carried in from another stage has the conversation and
    // not this stage's instructions, so a follow-up brings them along.
    carried:
      resume && Boolean(run.prompt) && subject.kind === "pipeline" && run.role === "stage"
        ? await sessionCameFromAnotherStage(ctx.db, subject.run)
        : false,
  });

  // A resumed card session keeps the prompt it started with, publishing
  // rule included; a carried one was just handed the stage prompt, which
  // states the rule already.
  const publishingReminder =
    resume && run.prompt && subject.kind === "pipeline" && run.role === "stage" && !basePrompt.includes(rolePrompt)
      ? PUBLISHING_REMINDER
      : "";
  const prompt = [basePrompt, resume && run.prompt ? repositoryInstructions(mounted).join("\n") : "", publishingReminder, input.setupWarning ?
    `Repository dependency setup failed before this turn. Diagnose and repair it inside the sandbox, then continue the task. If it cannot be repaired, explain the blocker and the next step. Do not report checks as passing without running them.\n\n${input.setupWarning}` : ""].filter(Boolean).join("\n\n");

  // The org's MCP gateway flags follow the profile's own extra args, so
  // a profile cannot shadow them and they read as one list to the CLI.
  const combinedArgs = [...profile.extraArgs, ...(input.mcpArgs ?? [])];
  const commandInput: BuildCommandInput = {
    prompt,
    model: profile.model,
    cwd: workdir,
    ...(run.cliSessionId ? { resumeSessionId: run.cliSessionId } : {}),
    ...(combinedArgs.length ? { extraArgs: combinedArgs } : {}),
    ...(input.credentials ? { credentials: input.credentials } : {}),
    ...(input.customProvider ? { customProvider: input.customProvider } : {}),
  };
  const live = liveSessionFor({ adapter, driver, subject, commandInput, attach: !input.sendInitialPrompt });
  /**
   * The agent may ask a person a question only where one can answer: a
   * card's own stage work, live. Everywhere else (judges, rebases,
   * swarms) the tool stays disabled, as it always was. Decided on a
   * fresh start only; a reattach never re-executes argv.
   */
  if (live && input.sendInitialPrompt && subject.kind === "pipeline" && run.role === "stage") {
    commandInput.askUser = true;
  }
  const liveChannel = live ? new LineChannel() : null;
  /**
   * The process's side of the conversation. A reattach opens it without
   * the handshake, which the process already had in its first life, and
   * without the prompt, which it already consumed.
   */
  const wire = live ? openLiveWire(live, commandInput, { attach: !input.sendInitialPrompt }) : null;
  if (wire && liveChannel) {
    for (const line of wire.open(input.sendInitialPrompt ? prompt : null)) liveChannel.write(line);
  }
  const argv = live ? live.buildCommand(commandInput) : adapter.buildCommand(commandInput);
  return {
    argv,
    live,
    liveChannel,
    wire,
    workdir,
    toolEnv: adapter.env?.(commandInput) ?? {},
    files: adapter.files?.(commandInput) ?? [],
  };
}

/**
 * Whether the session this run resumes was last used on another stage
 * of the card (see sessionToCarry): the newest conversation run queued
 * before this one names a different stage. A session card's runs all
 * name one stage, so it never reads as carried.
 */
async function sessionCameFromAnotherStage(db: AppContext["db"], run: PipelineRun): Promise<boolean> {
  const [previous] = await db
    .select({ stageId: agentRuns.stageId })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.featureId, run.featureId),
        eq(agentRuns.type, "pipeline"),
        ne(agentRuns.role, "judge"),
        ne(agentRuns.id, run.id),
        lte(agentRuns.queuedAt, run.queuedAt),
      ),
    )
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  return previous !== undefined && previous.stageId !== run.stageId;
}

/**
 * Whether this run's agent holds a live session over stdin, so a
 * message sent while it works reaches the process instead of waiting
 * for the run to end. Needs both halves: an adapter that speaks it and
 * a driver that can attach stdin.
 *
 * A reattach does not decide again. It speaks to the process its first
 * life started, which the run row recorded as the agent was exec'd: a
 * deploy in between must not have a one-shot process fed JSON, or a
 * live one left waiting on a stdin nobody will ever close. A row from
 * before that record went live only on a tool whose live mode is older
 * than it (not `liveSinceRecord`).
 */
export function liveSessionFor(input: {
  adapter: AgentAdapter;
  driver: SandboxDriver;
  subject: RunSubject;
  commandInput: BuildCommandInput;
  attach: boolean;
}): LiveSession | null {
  const { adapter, driver, subject, commandInput } = input;
  const { run } = subject;
  if (input.attach && typeof run.liveSession === "boolean") return run.liveSession ? adapter.live ?? null : null;
  const offered =
    adapter.live && driver.supportsStdin && (adapter.live.appliesTo?.(commandInput) ?? true) ? adapter.live : null;
  if (input.attach && offered?.liveSinceRecord) return null;
  return offered;
}

/**
 * One stdout line of a live process, shown to its protocol before it is
 * parsed. What the protocol answers goes straight back on stdin, unless
 * this process no longer speaks for the run (draining, or another
 * server adopted it): the owner's own connection answers then, and a
 * second answer to one request would be a reply to nothing.
 */
function readLiveLine(
  ctx: AppContext,
  runId: string,
  wire: LiveWire,
  channel: LineChannel,
  line: string,
  session: () => LiveConversationHandle | null,
) {
  const { write, events, asks, withdrawn } = wire.read(line);
  if (yielded(ctx, runId)) return events;
  for (const reply of write) channel.write(reply);
  /**
   * A question or a withdrawal goes to the conversation, which stores it
   * for a person or declines it when nobody can answer. Not awaited: the
   * stream keeps flowing while the row is written, and the agent is
   * blocked on the question anyway.
   */
  const conversation = session();
  if (asks?.length) {
    if (conversation) {
      conversation.ask(asks).catch((err: unknown) => reportLiveQuestionError(ctx, runId, err));
    } else {
      for (const asked of asks) for (const reply of wire.decline?.(asked, NOBODY_TO_ASK) ?? []) channel.write(reply);
    }
  }
  if (withdrawn?.length && conversation) {
    conversation.withdraw(withdrawn).catch((err: unknown) => reportLiveQuestionError(ctx, runId, err));
  }
  return events;
}

/**
 * The agent's stream ended, so nothing is waiting on its questions any
 * more: their cards go away. After any question still being stored, or
 * a question asked just before the end would be inserted after this
 * and wait on nobody. A process that no longer speaks for the run
 * leaves them to the one that does.
 */
async function closeQuestions(ctx: AppContext, runId: string, session: LiveConversationHandle | null): Promise<void> {
  await session?.recorded();
  if (yielded(ctx, runId)) return;
  await withdrawQuestions(ctx.db, runId).catch((err: unknown) => reportLiveQuestionError(ctx, runId, err));
}

function reportLiveQuestionError(ctx: AppContext, runId: string, err: unknown): void {
  console.warn(`could not record a question for run ${runId}:`, err);
  ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "live_question" });
}

/**
 * The transcript line saying the agent asked something. Its raw payload
 * names the question, which is what tells a watching console to show
 * the question with its choices.
 */
async function sayAsked(ctx: AppContext, runId: string, questionId: string, asked: LiveAsk): Promise<void> {
  const text = asked.questions.length === 1
    ? `The agent is asking: ${asked.questions[0]!.question}`
    : `The agent is asking ${asked.questions.length} questions: ${asked.questions.map((q) => q.question).join(" ")}`;
  await appendRunEvent(ctx, runId, { type: "message", role: "system", text, raw: { bento: "question", questionId } });
}

/** What this run's role is told to do, before any follow-up message. */
async function buildSubjectPrompt(
  ctx: AppContext,
  subject: RunSubject,
  mounted: { name: string; mountPath: string; testCommand?: string | null }[],
  handle: SandboxHandle,
  /** Whether the card tools reached the sandbox; only a stage prompt mentions them. */
  cardTools: boolean,
  /** The swarm's plan sources, each with its path in this workspace once written. */
  planSources: PlanSource[] = [],
): Promise<string> {
  if (subject.kind === "pipeline" && isSessionCard(subject.feature)) {
    return buildSessionPrompt(
      mounted,
      { name: subject.profile.name, skill: subject.profile.skill },
      `${handle.workdir}/${WORKSPACE_ARTIFACT_DIR}`,
      cardTools,
    );
  }
  if (subject.kind === "pipeline") {
    const allStages = await ctx.db
      .select()
      .from(stages)
      .where(eq(stages.pipelineId, subject.feature.pipelineId))
      .orderBy(asc(stages.position));
    return buildStagePrompt(
      subject.feature,
      subject.stage,
      allStages,
      mounted,
      { name: subject.profile.name, skill: subject.profile.skill },
      `${handle.workdir}/${WORKSPACE_ARTIFACT_DIR}`,
      cardTools,
    );
  }
  const agent = { name: subject.profile.name, skill: subject.profile.skill };
  /**
   * Which prompt a swarm run gets is its role's, not its board's.
   *
   * Every swarm role used to build the planner's prompt, which handed
   * a worker the goal, the plan-making instructions, and the sentence
   * about tools it does not have. An agent told to decompose a goal
   * decomposes it: the leaf it was actually given was never worked,
   * and the planner heard nothing back.
   */
  if (subject.run.role === "resolver" && subject.task) {
    const [landing] = await ctx.db
      .select()
      .from(swarmLandings)
      .where(eq(swarmLandings.resolverRunId, subject.run.id))
      .limit(1);
    const [design] = await ctx.db
      .select({ content: runArtifacts.content })
      .from(runArtifacts)
      .where(and(eq(runArtifacts.swarmId, subject.swarm.id), eq(runArtifacts.path, SWARM_DESIGN_PATH)))
      .limit(1);
    return buildResolverPrompt({
      branch: subject.branch,
      swarmBranch: subject.swarm.branchName ?? "",
      taskId: subject.task.id,
      taskTitle: subject.task.title,
      conflict:
        landing?.error
        ?? (typeof subject.task.flags?.conflict === "string" ? subject.task.flags.conflict : "(git did not say)"),
      design: design?.content ?? null,
      repositories: mounted,
      trailer: taskTrailer(subject.task.id),
      quote: quoteUntrusted,
    });
  }
  /*
   * A planner given one part of the plan gets its own prompt, for the
   * reason a worker does: handed the opening one, it would read
   * "split the goal into leaves" and start rewriting a tree somebody
   * else is halfway through.
   */
  if (subject.run.role === "subplanner" && subject.task) {
    return buildSubPlannerPrompt({
      swarm: subject.swarm,
      node: {
        id: subject.task.id,
        title: subject.task.title,
        description: subject.task.description,
      },
      agent,
      repositories: mounted,
      swarmInstructions: subject.swarm.plannerInstructions,
      hasDesign: await swarmHasDesign(ctx, subject.swarm.id),
      hasPlanSources: planSources.length > 0,
      planSourceDir: planSourceDirOf(handle, planSources),
    });
  }
  /*
   * The final check gets the judge's prompt, which is not the worker's
   * with a paragraph added: a worker is told to make a change and
   * commit it, and an agent told that will make one. The single most
   * useful property of a check is that it changes nothing.
   */
  if (subject.run.role === "judge" && subject.task) {
    /*
     * The swarm is read fresh every run, so a person who cleared its
     * judge and its completion command between the tick that put
     * the check on the tree and this run has left nothing to describe.
     * The check still exists and still gates the root, so it is given
     * an empty check rather than falling through: what it must not
     * get is the planner's prompt, which would tell an agent whose
     * tools are my_task, report and flag to build a plan.
     */
    return buildFinalCheckPrompt({
      swarm: subject.swarm,
      check: finalCheckFor(subject.swarm) ?? { judgeProfileId: null, completionCommand: null },
      agent,
      repositories: mounted,
      tasks: await tasksOf(ctx.db, subject.swarm.id),
    });
  }
  if (subject.run.role === "worker" && subject.task) {
    return buildWorkerPrompt({
      swarm: subject.swarm,
      task: subject.task,
      agent,
      repositories: mounted,
      branch: subject.branch,
      swarmInstructions: subject.swarm.workerInstructions,
      hasDesign: await swarmHasDesign(ctx, subject.swarm.id),
      hasPlanSources: planSources.length > 0,
      planSourceDir: planSourceDirOf(handle, planSources),
      messages: await takeNodeMessages(ctx.db, subject.task.id, subject.run.id),
    });
  }
  return buildPlannerPrompt({
    swarm: subject.swarm,
    agent,
    repositories: mounted,
    savedTasks: (await tasksOf(ctx.db, subject.swarm.id)).map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      nodeType: task.nodeType,
      parentId: task.parentId,
      parentRelation: task.parentRelation,
    })),
    swarmInstructions: subject.swarm.plannerInstructions,
    deliverable: subject.swarm.deliverable,
    sectionDir: SECTION_DIR,
    /*
     * The plan the person handed over, on every planner turn rather
     * than the first only: a fresh session on a later turn has to be
     * told what the tree was built from, and the sources never change.
     */
    planMode: subject.swarm.planMode,
    planSources,
    planSourceDir: planSourceDirOf(handle, planSources),
    /*
     * And, on a swarm that started from an existing branch, what is on
     * that branch and what is still being asked about it.
     *
     * Only on the planner's first turn. A later turn is woken by the
     * wake message, which carries what has changed; repeating the
     * review on every wake would spend tokens restating what the
     * planner already turned into tasks, and would make a comment
     * somebody resolved go on being planned about.
     */
    startBranch: await startBranchState(ctx, subject),
  });
}

/**
 * What the swarm's starting branch holds, for the planner's first
 * prompt, or null.
 *
 * Both halves read by the server rather than by the agent. The commits
 * come out of the checkout the planner is about to work in, and the
 * pull requests come through the organization's own GitHub connection,
 * which is a credential that never enters a sandbox.
 *
 * Nothing here fails a run. A swarm that could not be told what is on
 * its branch still has the branch, and a planner working from the code
 * in front of it is the ordinary case for every swarm that started
 * from the default branch.
 */
async function startBranchState(
  ctx: AppContext,
  subject: RunSubject & { kind: "swarm" },
): Promise<StartBranchState | null> {
  const branch = subject.swarm.startBranch;
  if (!branch || subject.task) return null;
  // Only the first planner turn. A later one is woken with what has
  // changed, and a review restated every time is a review the planner
  // plans about twice.
  const [earlier] = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.swarmId, subject.swarm.id),
        eq(agentRuns.role, "planner"),
        ne(agentRuns.id, subject.run.id),
      ),
    )
    .limit(1);
  if (earlier) return null;

  const repoRows = await ctx.db
    .select({ name: repositories.name, repoUrl: repositories.repoUrl, localPath: repositories.localPath })
    .from(repositories)
    .where(eq(repositories.projectId, subject.swarm.projectId))
    .orderBy(asc(repositories.position));

  const commits = await branchCommits(repoRows[0]?.localPath ?? null, branch);
  const pullRequests = await reviewForBranch(ctx, subject.organizationId, branch, repoRows).catch(() => []);
  if (commits.length === 0 && pullRequests.length === 0) {
    // Nothing to say beyond the branch's name, which is still worth
    // saying: the planner has to know its tasks are not starting from
    // the default branch.
    return { branch, commits: [], pullRequests: [] };
  }
  return { branch, commits, pullRequests };
}

/** How much of a branch's history the planner is shown. */
/**
 * git, promisified. Only for reads: anything that commits goes
 * through the landing helpers, which set an identity first.
 */
const runGit = promisify(execFileCb);

const START_BRANCH_COMMITS = 20;

/** The newest commits on a branch, read out of the checkout on this host. */
async function branchCommits(
  localPath: string | null,
  branch: string,
): Promise<{ sha: string; subject: string }[]> {
  if (!localPath || !isSafeBranchName(branch)) return [];
  try {
    const { stdout } = await runGit(
      "git",
      ["-C", localPath, "log", `--max-count=${START_BRANCH_COMMITS}`, "--format=%H%x1f%s%x1e", branch, "--"],
      { env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat" }, maxBuffer: 8 * 1024 * 1024 },
    );
    return stdout
      .split("\u001e")
      .map((record) => record.replace(/^\n/, ""))
      .filter((record) => record.length > 0)
      .map((record) => {
        const [sha, subject] = record.split("\u001f");
        return sha && subject !== undefined ? { sha, subject } : null;
      })
      .filter((row): row is { sha: string; subject: string } => row !== null);
  } catch {
    // A branch this host has never fetched, or a driver whose
    // repository lives inside the machine. The pull request half still
    // answers, and it is the half that matters.
    return [];
  }
}

/**
 * The swarm's branch, read out of the machine that holds it.
 *
 * Only reached on a driver whose sandboxes keep their own clones, and
 * only for a worker: the planner and the resolver work the swarm's own
 * machine, where the branch is already checked out.
 *
 * A swarm with no machine recorded has no branch anywhere either, so
 * there is nothing to carry and the worker's seed from the remote is
 * the right starting point. Everything else is an error rather than a
 * fallback, because the fallback is the repository's default branch
 * and nothing downstream could tell that apart from the swarm's head.
 */
async function swarmBranchBundles(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  repoRows: (typeof repositories.$inferSelect)[],
): Promise<Map<string, { branch: string; data: Buffer }>> {
  if (!swarm.sandboxId) return new Map();
  const [row] = await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarm.sandboxId)).limit(1);
  if (row && row.status !== "destroyed") {
    try {
      await wakeSwarmSandbox(ctx, row, swarm, swarm.plannerProfileId);
      return await exportSwarmBranch(
        driverForSandbox(ctx.drivers, row, ctx),
        { externalId: row.externalId, provider: row.provider, workdir: row.workdir },
        repoRows.map((repo) => ({ name: repo.name, defaultBranch: repo.defaultBranch })),
        swarm.branchName ?? swarmBranchName(swarm.slug),
      );
    } catch (err) {
      // The row said live and the machine was not there. The wake has
      // marked it destroyed, and the branch comes from GitHub below.
      if (!(err instanceof SandboxGone)) throw err;
    }
  }
  // The swarm's machine is gone: its branch is read back from GitHub,
  // where every landing pushed it, rather than the worker quietly
  // starting from the base branch.
  const bundles = await remoteBranchBundles(ctx, {
    organizationId: swarm.organizationId,
    branch: swarm.branchName ?? swarmBranchName(swarm.slug),
    pushedHeads: swarm.pushedHeads,
    repoRows,
  });
  // Nothing on GitHub either. With nothing landed yet the swarm's
  // branch is still its base and the seed is right; with tasks landed
  // it is a branch that no longer exists anywhere, and a worker cut
  // from the base would write against code the swarm had moved past.
  if (bundles.size === 0 && (await swarmHasLandedWork(ctx, swarm.id))) throw new SwarmBranchLost(swarm.id);
  return bundles;
}

/**
 * The swarm's branch was lost with its machine, tasks had landed on
 * it, and GitHub holds no copy. A run that meets this is refused
 * before a machine is made, with SWARM_BRANCH_LOST_MESSAGE, rather
 * than started on a fresh clone that silently lacks the landed work.
 */
export class SwarmBranchLost extends Error {
  readonly swarmId: string;

  constructor(swarmId: string) {
    super(SWARM_BRANCH_LOST_MESSAGE);
    this.name = "SwarmBranchLost";
    this.swarmId = swarmId;
  }
}

/** Whether any task has landed on the swarm's branch. */
async function swarmHasLandedWork(ctx: AppContext, swarmId: string): Promise<boolean> {
  const [landed] = await ctx.db
    .select({ id: swarmLandings.id })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarmId), eq(swarmLandings.status, "landed")))
    .limit(1);
  return Boolean(landed);
}

/**
 * The commands an agent left in a task's machine could be running
 * under: this run's own, and the binary of every agent an earlier run
 * of the task used, since a reassigned leaf leaves the old agent's
 * process under its own name.
 */
async function leftoverAgentCommands(ctx: AppContext, taskId: string, argv: string[]): Promise<string[][]> {
  const earlier = await ctx.db
    .selectDistinct({ cli: agentProfiles.cli })
    .from(agentRuns)
    .innerJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
    .where(eq(agentRuns.swarmTaskId, taskId));
  const commands = [argv];
  const seen = new Set([argv[0]]);
  for (const { cli } of earlier) {
    const binary = AGENT_CLI_BINARIES[cli as AgentCli];
    if (!binary || seen.has(binary)) continue;
    seen.add(binary);
    commands.push([binary]);
  }
  return commands;
}

/**
 * The swarm's branch from GitHub, for remaking the swarm's own machine
 * after the one that held it was destroyed. Nothing when the machine
 * is still there (a hibernated one is restored from its snapshot) or
 * the swarm has nothing landed to restore.
 *
 * Throws SwarmBranchLost when the machine is gone, tasks have landed
 * on its branch, and GitHub gives nothing back. Production made a
 * fresh clone there: the sprite that held two landed tasks was reaped,
 * the fallback provider cloned the base branch, and the swarm went on
 * landing onto a branch without them, with nothing to say so.
 */
async function swarmRestoreBundles(
  ctx: AppContext,
  swarm: typeof swarms.$inferSelect,
  repoRows: (typeof repositories.$inferSelect)[],
): Promise<{ startFromBundles?: Map<string, { branch: string; data: Buffer }> }> {
  const [row] = swarm.sandboxId
    ? await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, swarm.sandboxId)).limit(1)
    : [];
  if (row && row.status !== "destroyed") {
    /*
     * A row that says the machine is there is asked, once the swarm has
     * landed work to lose: a sprite deleted outside Bento, or a Modal box
     * past its 24 hour cap with no snapshot, would otherwise be made
     * again by name as a fresh clone, and the planner would go on from
     * a branch without the landed tasks. The wake marks such a row
     * destroyed, and the restore below then reads GitHub or says the
     * branch is lost.
     */
    if (!(await swarmHasLandedWork(ctx, swarm.id))) return {};
    try {
      await wakeSwarmSandbox(ctx, row, swarm, swarm.plannerProfileId);
      return {};
    } catch (err) {
      if (!(err instanceof SandboxGone)) {
        // A provider that could not answer: provisioning asks it again
        // and fails the run its own way if it is still down.
        console.warn(`could not confirm swarm ${swarm.id}'s machine before its run:`, err);
        return {};
      }
    }
  }
  const bundles = await remoteBranchBundles(ctx, {
    organizationId: swarm.organizationId,
    branch: swarm.branchName ?? swarmBranchName(swarm.slug),
    pushedHeads: swarm.pushedHeads,
    repoRows,
  });
  if (bundles.size > 0) return { startFromBundles: bundles };
  if (await swarmHasLandedWork(ctx, swarm.id)) throw new SwarmBranchLost(swarm.id);
  return {};
}

/**
 * The card's branch read back from GitHub, for a card with no machine
 * that Bento pushed the branch of: the idle reaper pushes it before it
 * releases the machine (idle-card-sandbox.ts), and a publish pushes it
 * too. A card that still has a machine has its branch there, and a card
 * that never pushed this branch has nothing to restore.
 *
 * A branch already in the base branch (merged without the rotation in
 * branch-rotation.ts seeing it, or pushed before anything was committed)
 * is not restored: the machine cuts it from the base as it is now,
 * which holds all of it, rather than from a point the base has moved past.
 */
async function cardRestoreBundles(
  ctx: AppContext,
  feature: typeof features.$inferSelect,
  branch: string,
  repoRows: (typeof repositories.$inferSelect)[],
  say: (text: string) => Promise<void>,
): Promise<{ startFromBundles?: Map<string, { branch: string; data: Buffer }> }> {
  const pushedHeads = feature.pushedHeads?.[branch];
  if (!pushedHeads || Object.keys(pushedHeads).length === 0) return {};
  const [live] = await ctx.db
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(and(eq(sandboxes.featureId, feature.id), ne(sandboxes.status, "destroyed")))
    .limit(1);
  if (live) return {};
  const bundles = await remoteBranchBundles(ctx, { organizationId: feature.organizationId, branch, pushedHeads, repoRows });
  for (const repo of repoRows) {
    if (!bundles.get(repo.name)?.inBase) continue;
    bundles.delete(repo.name);
    const base = repo.defaultBranch;
    await say(
      repoRows.length > 1
        ? `Everything on ${branch} in ${repo.name} is already in ${base}, so ${repo.name} continues from ${base} as it is now.`
        : `Everything on ${branch} is already in ${base}, so this card continues from ${base} as it is now.`,
    );
  }
  if (bundles.size === 0) return {};
  await say(`This card's sandbox was released, so a new one is starting from ${branch} as it was saved to GitHub.`);
  return { startFromBundles: bundles };
}

/** Whether the planner has written the design note a worker is told to read. */
/**
 * The swarm's plan sources, with a copy of each written into this
 * run's workspace and its path recorded on it.
 *
 * A failure to write is a failure of the run: a planner told its plan
 * is a PDF it cannot open would plan from nothing, and the person
 * would be billed for a plan written blind. A driver that cannot take
 * stdin is not a failure; the sources then have no path, and the
 * prompt says they are only in the text.
 */
async function planSourcesInWorkspace(
  ctx: AppContext,
  driver: SandboxDriver,
  handle: SandboxHandle,
  swarmId: string,
): Promise<PlanSource[]> {
  const sources = await loadPlanSources(ctx.db, swarmId);
  if (sources.length === 0) return sources;
  const paths = await writePlanSourceFiles(driver, ctx.artifacts, handle, sources);
  return sources.map((source) => ({ ...source, path: paths?.get(source.id) ?? null }));
}

/** Where the sources are in this workspace, when any were written there. */
function planSourceDirOf(handle: SandboxHandle, sources: PlanSource[]): string | null {
  return sources.some((source) => source.path) ? `${handle.workdir}/${PLAN_SOURCE_DIR}` : null;
}

async function swarmHasDesign(ctx: AppContext, swarmId: string): Promise<boolean> {
  const [row] = await ctx.db
    .select({ id: runArtifacts.id })
    .from(runArtifacts)
    .where(and(eq(runArtifacts.swarmId, swarmId), eq(runArtifacts.path, SWARM_DESIGN_PATH)))
    .limit(1);
  return Boolean(row);
}

/**
 * A swarm remembers the branch and the machine its first run got, so
 * stopping it, landing onto it, or reaping it later does not have to
 * rebuild either name from a slug the team may since have renamed.
 */
async function recordSwarmWorkspace(
  ctx: AppContext,
  subject: RunSubject & { kind: "swarm" },
  sandboxId: string,
  branch: string,
): Promise<void> {
  // A worker's machine and branch are the leaf's, not the swarm's.
  if (subject.task) {
    if (subject.task.branchName === branch) return;
    await ctx.db
      .update(swarmTasks)
      .set({ branchName: branch, updatedAt: new Date() })
      .where(eq(swarmTasks.id, subject.task.id));
    return;
  }
  if (subject.swarm.branchName === branch && subject.swarm.sandboxId === sandboxId) return;
  await ctx.db
    .update(swarms)
    .set({ branchName: branch, sandboxId, updatedAt: new Date() })
    .where(eq(swarms.id, subject.swarm.id));
}

/** Whether the model proxy failed a request of this run's; a lookup that errors reads as no. */
async function proxyFailedUnder(ctx: AppContext, runId: string): Promise<boolean> {
  try {
    return await runHadModelProxyFailure(ctx, runId);
  } catch (err) {
    console.warn(`could not read whether the model proxy failed run ${runId}:`, err);
    return false;
  }
}

async function finishRun(
  ctx: AppContext,
  runId: string,
  outcome: {
    ok: boolean;
    sessionId?: string;
    costUsd?: number;
    inputTokens?: number;
    outputTokens?: number;
    numTurns?: number;
    error?: string;
    /** Set only by a path that knows Bento or the sandbox failed the run, which is then not billed. */
    fault?: RunFault | undefined;
  },
  exitCode: number | null,
  /**
   * A run a person interrupted and then left: closed as cancelled, with
   * no error, but billed and recorded like any run that finished,
   * because the agent did the work it reported before the interrupt.
   */
  { stopped = false }: { stopped?: boolean } = {},
): Promise<void> {
  // Ending runs belongs to the successor once shutdown starts, and to
  // the adopter once a run was adopted; see the yield checks in the
  // executor loops.
  if (yielded(ctx, runId)) return;
  const status = stopped ? "cancelled" : outcome.ok ? "succeeded" : "failed";
  /**
   * A run the model proxy failed under is Bento's failure, whatever the
   * agent made of the error it was handed: the proxy stamps its grant
   * when it could not do its part (a lookup, a decryption, its own
   * code), clears the stamp when the provider answers a later request,
   * and the stamp is read here rather than any sentence the run left.
   * A provider it could not reach is the provider's failure and never
   * stamped. A fault the caller already knew stands.
   */
  if (!outcome.ok && !stopped && outcome.fault === undefined && (await proxyFailedUnder(ctx, runId))) {
    outcome = { ...outcome, fault: "bento" };
  }
  // A stop the person asked for is billed for the work before it.
  const billable = stopped || isBillable(outcome);
  /**
   * What this run cost, and how well that is known, worked out before
   * the run is closed and written in the same statement that closes it.
   *
   * Before, so the tier and the figure land together: a run whose cost
   * was written by a second update would be readable for an instant as
   * a finished run that cost nothing, and the budget is read on exactly
   * that path. The rollup onto the swarm happens after the compare and
   * set below, so it happens once however many loops are driving this
   * run.
   */
  const charge = billable
    ? await chargeForRun(ctx.db, runId, outcome).catch((err: unknown) => {
        // A ledger that cannot be worked out must not turn a finished run
        // into a failed one. The run still ends; its cost reads as not
        // recorded, which is what null in that column means.
        console.warn(`could not work out what run ${runId} cost:`, err);
        ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
        return null;
      })
    : null;
  /**
   * Compare-and-set: only a run still active can be finished, and only
   * whoever moved it gets to write the rest (the transcript line, the
   * done signal, the message delivery). During a restart two loops can
   * briefly drive one run, and without this the loser overwrote the
   * winner's terminal status and stamped a spurious failure line onto a
   * run that had succeeded.
   */
  const [closed] = await ctx.db
    .update(agentRuns)
    .set({
      status,
      endedAt: new Date(),
      billable,
      exitCode,
      /**
       * Only when the agent actually said. Overwriting with null on a
       * run that died without a result erased a still valid session id
       * and then the failure text advised "send a message to continue",
       * which silently started a cold conversation. Cancel always kept
       * the column; failure now does too.
       */
      ...(outcome.sessionId !== undefined ? { cliSessionId: outcome.sessionId } : {}),
      /**
       * A reported price or an estimate priced from reported tokens.
       * If the agent reported neither, null means unknown cost.
       */
      costUsd: !billable
        ? null
        : charge
          ? String(charge.usd)
          : outcome.costUsd !== undefined
            ? String(outcome.costUsd)
            : null,
      ...(charge
        ? {
            costTier: charge.tier,
            inputTokens: charge.inputTokens,
            outputTokens: charge.outputTokens,
            pricePerMtok: charge.pricePerMtok,
          }
        : {}),
      numTurns: outcome.numTurns ?? null,
      // No error on a stop: clients render run.error as a failure reason.
      error: stopped ? null : (outcome.error ?? null),
    })
    .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .returning({ id: agentRuns.id, swarmId: agentRuns.swarmId, swarmTaskId: agentRuns.swarmTaskId });
  if (!closed) return;
  /*
   * The swarm's own totals, behind the compare and set so a run is
   * charged once. Its failure is never the run's: a swarm whose spend
   * is a few cents behind is a reporting problem, and a run that
   * refused to finish because of one is a branch nobody chose.
   */
  if (charge) {
    await applyRunCharge(ctx.db, closed, charge).catch((err: unknown) => {
      console.warn(`could not add run ${runId} to its swarm's ledger:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
    });
  }
  // The run is over, so its gateway token is too. Behind the CAS, so it
  // fires exactly once; a failure here never fails the close.
  await revokeRunGrant(ctx, runId);
  await announceRunFinished(ctx, runId, status, billable);

  /**
   * The reason goes into the transcript, because the transcript is the
   * only thing every client shows. A run that dies before its agent
   * starts (no credentials, no sandbox) used to fail with an empty
   * transcript: the reason sat in a column nothing rendered, and the
   * card just read "failed" with nothing to act on.
   *
   * Only when the transcript does not already end in the agent's own
   * result: an agent that reported its failure said so on its final
   * event, and saying it twice reads like two failures. A result event
   * that carried no error text explained nothing, so the reason still
   * goes in; without this, claude-code's bare error_during_execution
   * results left the card reading "no reason reported" while the
   * enriched reason sat in a column nothing rendered.
   */
  if (!outcome.ok && !stopped && outcome.error) {
    const [reported] = await ctx.db
      .select({ payload: runEvents.payload })
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), eq(runEvents.type, "result")))
      .limit(1);
    const resultExplained =
      reported !== undefined &&
      typeof (reported.payload as { error?: unknown } | null)?.error === "string" &&
      ((reported.payload as { error: string }).error.trim() !== "");
    if (!resultExplained) {
      const event = { type: "message" as const, role: "system" as const, text: outcome.error };
      await appendRunEvent(ctx, runId, event);
      // The board card should say why it went red, not just that it did.
      const [owner] = await ctx.db
        .select({ featureId: features.id, projectId: features.projectId })
        .from(agentRuns)
        .innerJoin(features, eq(features.id, agentRuns.featureId))
        .where(eq(agentRuns.id, runId));
      const spoken = runOutputPreview(event);
      if (owner && spoken) {
        ctx.bus.emitBoardEvent({
          type: "run_output",
          projectId: owner.projectId,
          featureId: owner.featureId,
          runId,
          text: spoken,
        });
      }
    }
  }

  // Wakes every open stream for this run so none of them has to poll.
  ctx.bus.emitRunDone(runId, status);

  // Messages the run took but never confirmed go back first, so the
  // delivery below hands them to the next run instead of losing them.
  await requeueUndelivered(ctx.db, runId);
  // A swarm run's node messages; a card's run has none to put back.
  if (closed.swarmId) await requeueUndeliveredNodeMessages(ctx.db, runId);
  await deliverQueuedMessage(ctx, runId);

  // A stop is the person's own doing, and a cancel posts nothing either.
  if (!stopped) await queueRunFinishedSlack(ctx, runId);
}

/**
 * Delivers messages that arrived while the run was still going. A
 * headless CLI cannot hear mid-flight, so they waited as rows on the
 * card; now that the run is over they become one follow-up run, oldest
 * first. Resumable tools continue the same session; pool receives the
 * stage context again. Cancel counts as an ending too: someone
 * who stops the agent and types a redirect means the redirect. Claims
 * lock rows, so two terminal paths racing deliver each message once.
 */
export async function deliverQueuedMessage(ctx: AppContext, runId: string): Promise<void> {
  const [run] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  // Messages are parked on a card, so a run that is not a card's has
  // none waiting. Every terminal path calls this, including a swarm's.
  if (!run || !isPipelineRun(run)) return;
  const claimed = await claimQueuedMessages(ctx.db, run.featureId);
  if (claimed.length === 0) return;
  const ids = claimed.map((m) => m.id);
  const [feature] = await ctx.db.select().from(features).where(eq(features.id, run.featureId));
  if (!feature) {
    await requeueMessages(ctx.db, ids);
    return;
  }

  /**
   * A send-back moved the card onto a different stage while this run
   * was ending. Parked messages wait for the person to start the
   * destination conversation, rather than auto-starting the new stage's
   * agent with no explanation of the redo. The composer claims them
   * when that message is sent.
   *
   * Backlog is not a stage change in this sense: currentStageId is
   * null, runs still carry the stage they ran on, and a follow-up
   * keeps that conversation (see followUpSource). Treating null as a
   * mismatch swallowed parked messages on every card that had never
   * left the backlog.
   */
  if (feature.currentStageId && run.stageId !== feature.currentStageId) {
    await requeueMessages(ctx.db, ids);
    return;
  }
  // A follow-up would start another run. With no checkout that run
  // is cancelled at once, so the messages wait until a repository exists.
  if (!(await projectHasRepositories(ctx.db, feature.projectId))) {
    await requeueMessages(ctx.db, ids);
    return;
  }

  /**
   * A judge's end can be what frees the card, but the judge is not the
   * conversation: inheriting its profile and session had the reviewer
   * answering the user's follow-up inside the judging session. The
   * newest run that is not a judge run is whose agent and session the
   * message continues, unless the card has moved stages: then the
   * pipeline agent for the stage the card is in takes over.
   */
  const conversation = run.role === "judge" ? await latestConversationRun(ctx.db, run.featureId) : run;
  const source = await resolveFollowUpRun(ctx.db, feature, conversation ?? run);

  // The continuation acts as whoever wrote these messages, not whoever
  // started the run they follow: a per-user MCP server must serve
  // member B's own connection when B sends the follow-up on A's card.
  // The messages are one delivery, so the newest author wins; falling
  // back to the prior conversation run's starter when the column is
  // null. Read off the run row, not the follow-up source, which is a
  // projection of which agent and session answer, not of who acts.
  const author = claimed.map((m) => m.userId).filter((id): id is string => id !== null).at(-1);
  const priorStarter = (conversation ?? run).startedBy;

  const next = await startRunIfIdle(ctx.db, {
    type: "pipeline" as const,
    featureId: feature.id,
    stageId: source.stageId,
    agentProfileId: source.agentProfileId,
    prompt: claimed.map((m) => m.text).join("\n"),
    cliSessionId: source.cliSessionId,
    executor: source.executor,
    startedBy: author ?? priorStarter,
  }, ctx.entitlements, ctx.analytics, undefined, ctx.env.BENTO_MODE);
  if (next === "busy") {
    // Another run started in the gap; the messages wait for its end.
    await requeueMessages(ctx.db, ids);
    return;
  }
  // The card was deleted between the read and the insert, so there is
  // nothing to deliver the message to and nowhere to park it.
  if (next === "gone") return;
  if ("outOfCompute" in next) {
    // Out of compute: back to queued rather than lost to a limit the
    // sender may not even have hit yet. The stranded sweep retries once
    // the allowance returns.
    await requeueMessages(ctx.db, ids);
    return;
  }
  // Delivered, not merely sent: they are this run's prompt now, carried
  // durably by the run row, so its failure is something to read and
  // resume rather than a message to hand out again.
  await markMessagesDelivered(ctx.db, ids, next.id);
  ctx.bus.emitBoardEvent({
    type: "run_updated",
    projectId: feature.projectId,
    featureId: feature.id,
    runId: next.id,
    status: "queued",
  });
  if (source.executor === "server") await enqueueRun(ctx, next.id);
}

/**
 * Boot sweep for messages with no owner. Two ways a message strands: a
 * claim whose process died between claiming and assigning a run, and
 * sent rows whose run reached a terminal state on a path that could not
 * put them back (a crash, an interrupted close from an older version).
 * Both go back to queued; then any card holding queued messages with
 * nothing running gets a delivery kicked off from its newest run. This
 * is what guarantees a parked message always has a next chance, instead
 * of waiting on a terminal-path delivery that already happened.
 */
async function sweepStrandedMessages(ctx: AppContext): Promise<void> {
  await requeueDanglingClaims(ctx.db);
  await ctx.db.execute(sql`
    update feature_messages set status = 'queued', run_id = null, sent_at = null
    where status = 'sent' and run_id in (
      select id from agent_runs where status in ('succeeded', 'failed', 'cancelled')
    )
  `);
  const stranded = await ctx.db
    .selectDistinct({ featureId: featureMessages.featureId })
    .from(featureMessages)
    .where(eq(featureMessages.status, "queued"));
  for (const row of stranded) {
    const [lastRun] = await ctx.db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.featureId, row.featureId))
      .orderBy(desc(agentRuns.queuedAt))
      .limit(1);
    // No run yet: the messages wait for the card's first start.
    if (!lastRun) continue;
    // An active run's own end delivers; resumed runs count as active.
    if ((ACTIVE_RUN_STATUSES as readonly string[]).includes(lastRun.status)) continue;
    await deliverQueuedMessage(ctx, lastRun.id);
  }
}

/**
 * One line of what the agent said, sized for a card face. Assistant
 * and system messages only: tool events carry no sentence, and result
 * payloads repeat what the last message already said.
 */
export function runOutputPreview(event: { type: string; role?: string; text?: string }): string | null {
  if (event.type !== "message") return null;
  if (event.role !== "assistant" && event.role !== "system") return null;
  const line = (event.text ?? "").replaceAll(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** Failure text can be agent stderr, which is unbounded and untrusted. */
const ERROR_PROPERTY_CAP = 500;

/**
 * Wall-clock seconds from the agent starting to the run ending, or
 * null when the run never started (a cancel from the queue) so a
 * dashboard's average is not dragged down by zeros.
 */
export function runDurationSeconds(startedAt: Date | null, endedAt: Date | null): number | null {
  if (!startedAt || !endedAt) return null;
  const seconds = (endedAt.getTime() - startedAt.getTime()) / 1000;
  return seconds < 0 ? null : Math.round(seconds * 1000) / 1000;
}

/**
 * The one builder of the "agent run finished" event, shared with the
 * runner report route so the two executors cannot drift apart on the
 * event's shape. Reads the persisted row, so it reports what actually
 * ended, not what a request body claimed. Awaited by its callers: a
 * detached capture raced the shutdown flush, and lost exactly the runs
 * that finish in the last second before every deploy.
 */
export async function captureRunFinished(
  ctx: AppContext,
  runId: string,
  status: "succeeded" | "failed" | "cancelled",
): Promise<void> {
  const analytics = ctx.analytics;
  if (!analytics) return;
  try {
    /**
     * Both boards, so both are joined and neither is required.
     *
     * A swarm's run has no feature, and an inner join on it dropped
     * every one of them: no swarm run reported that it had finished,
     * and its cost, turns and exit code were lost. The project and the
     * organization come from whichever parent this run actually has.
     */
    const [row] = await ctx.db
      .select({
        startedBy: agentRuns.startedBy,
        type: agentRuns.type,
        featureId: agentRuns.featureId,
        stageId: agentRuns.stageId,
        swarmId: agentRuns.swarmId,
        swarmTaskId: agentRuns.swarmTaskId,
        role: agentRuns.role,
        executor: agentRuns.executor,
        costUsd: agentRuns.costUsd,
        numTurns: agentRuns.numTurns,
        exitCode: agentRuns.exitCode,
        error: agentRuns.error,
        startedAt: agentRuns.startedAt,
        endedAt: agentRuns.endedAt,
        agentProfileId: agentRuns.agentProfileId,
        harness: agentProfiles.cli,
        model: agentProfiles.model,
        featureOrganizationId: features.organizationId,
        featureProjectId: features.projectId,
        swarmOrganizationId: swarms.organizationId,
        swarmProjectId: swarms.projectId,
      })
      .from(agentRuns)
      .leftJoin(features, eq(features.id, agentRuns.featureId))
      .leftJoin(swarms, eq(swarms.id, agentRuns.swarmId))
      .innerJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
      .where(eq(agentRuns.id, runId))
      .limit(1);
    if (!row) return;
    analytics.capture({
      event: "agent run finished",
      userId: row.startedBy ?? null,
      organizationId: row.featureOrganizationId ?? row.swarmOrganizationId,
      properties: {
        status,
        success: status === "succeeded",
        run_id: runId,
        type: row.type,
        feature_id: row.featureId,
        stage_id: row.stageId,
        swarm_id: row.swarmId,
        swarm_task_id: row.swarmTaskId,
        project_id: row.featureProjectId ?? row.swarmProjectId,
        role: row.role,
        executor: row.executor,
        // Which agent CLI ran the card and which model it was pointed
        // at, read from the profile the run was created with. The
        // profile is editable, so a run reports the profile as it is
        // when the run ends; the runs table does not snapshot either.
        agent_profile_id: row.agentProfileId,
        harness: row.harness,
        model: row.model,
        duration_seconds: runDurationSeconds(row.startedAt, row.endedAt),
        cost_usd: row.costUsd === null ? null : Number(row.costUsd),
        num_turns: row.numTurns,
        exit_code: row.exitCode,
        // Capped: the column holds whatever the agent's failure said,
        // and a third party analytics store is no place for its tail.
        error: row.error === null ? null : row.error.slice(0, ERROR_PROPERTY_CAP),
      },
    });
  } catch (err) {
    console.warn(`could not record analytics for run ${runId}:`, err);
  }
}

/**
 * Tells the deployment a run is over, so it can record what it cost,
 * and tells analytics how it ended.
 *
 * The billing announcement stays fire and forget: a billing module
 * that cannot be reached must not fail a run that already finished.
 * The analytics capture is awaited so it is enqueued before the caller
 * moves on, which keeps "finished" ahead of the follow-up run's
 * "started" and inside the shutdown flush. Every server-executed
 * terminal path comes through here behind its caller's
 * compare-and-set; the runner report route calls captureRunFinished
 * directly, because its runs bill the runner's own machine and have no
 * onRunFinished to announce.
 */
async function announceRunFinished(
  ctx: AppContext,
  runId: string,
  status: "succeeded" | "failed" | "cancelled",
  billable = true,
): Promise<void> {
  const announce = ctx.entitlements?.onRunFinished;
  if (announce && billable) {
    void announce(runId).catch((err: unknown) => {
      console.warn(`could not record what run ${runId} cost:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "billing_on_run_finished" });
    });
  }
  await captureRunFinished(ctx, runId, status);
  try {
    await scheduleSandboxHibernation(ctx, runId);
  } catch (err) {
    console.warn(`could not schedule hibernation for run ${runId}:`, err);
    ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "sandbox_hibernate" });
  }
}

/** A run the user stopped. Terminal, but not a failure. */
export async function markCancelled(ctx: AppContext, runId: string): Promise<void> {
  /**
   * What it spent before it was stopped, worked out and written the
   * same way a run that ended by itself has it written: before the
   * compare and set, so the tier and the figure land with the status.
   *
   * A stopped run with no usable cost data stays unreported. We do not
   * invent a dollar charge for the time it ran.
   *
   * A card's run is unaffected: chargeForRun tiers one only when it
   * actually reported, so the Spend page's totals keep meaning what
   * they have always meant.
   */
  const charge = await chargeForRun(ctx.db, runId, {}).catch((err: unknown) => {
    console.warn(`could not work out what cancelled run ${runId} cost:`, err);
    ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
    return null;
  });
  const [closed] = await ctx.db
    .update(agentRuns)
    // No error: a cancellation is a choice, and clients render run.error
    // as a failure reason.
    .set({
      status: "cancelled",
      endedAt: new Date(),
      error: null,
      ...(charge
        ? {
            costUsd: String(charge.usd),
            costTier: charge.tier,
            inputTokens: charge.inputTokens,
            outputTokens: charge.outputTokens,
            pricePerMtok: charge.pricePerMtok,
          }
        : {}),
    })
    // Same compare-and-set as finishRun: a run another path already
    // ended is not cancelled twice, and the loser changes nothing.
    .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .returning({ id: agentRuns.id, swarmId: agentRuns.swarmId, swarmTaskId: agentRuns.swarmTaskId });
  if (!closed) return;
  // Behind the compare and set, so a run is charged once however many
  // paths tried to stop it. Its failure is never the cancel's.
  if (charge) {
    await applyRunCharge(ctx.db, closed, charge).catch((err: unknown) => {
      console.warn(`could not add cancelled run ${runId} to its swarm's ledger:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
    });
  }
  await revokeRunGrant(ctx, runId);
  await announceRunFinished(ctx, runId, "cancelled");
  ctx.bus.emitRunDone(runId, "cancelled");
  await requeueUndelivered(ctx.db, runId);
  // A swarm run's node messages; a card's run has none to put back.
  if (closed.swarmId) await requeueUndeliveredNodeMessages(ctx.db, runId);
  await deliverQueuedMessage(ctx, runId);
  /*
   * A swarm hears about it through a tick, as from every other way a
   * run ends. Not every caller settles after this (the executor's own
   * abort path does not), and a swarm whose planner was stopped and
   * whose tick never came sat with that planner's news and messages
   * until something else happened to tick it. The tick is keyed by the
   * swarm, so a caller that also settles costs nothing extra.
   */
  if (closed.swarmId) {
    await enqueueSwarmTick(ctx, closed.swarmId).catch((err: unknown) => {
      console.warn(`could not tick swarm ${closed.swarmId} after cancelling run ${runId}:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "swarm_tick" });
    });
  }
}

/**
 * Puts the runs the previous process left behind back on the rails.
 *
 * A server-executed run's moving parts live in this process's memory:
 * the exec stream to the sandbox, the abort handle, the stdin channel.
 * A deploy kills all of them while the row stays "starting" or
 * "running", and nothing else would ever touch it again: the worker
 * drops jobs for runs already picked up, the reaper only looks at
 * runner-executed claims, and startRunIfIdle refuses the card as busy.
 * The card used to sit "running" forever, its gate unevaluated, its
 * transcript cut off mid-sentence, its sandbox possibly still billing.
 *
 * The sandbox outlives this process, and on drivers that can attach,
 * so does the agent: the sprite keeps a disconnected command running
 * through its grace period (see EXEC_DISCONNECT_GRACE), and boot
 * reattaches to it and lets the run finish as if nothing happened. A
 * deploy longer than the grace finds no session, and the run is closed
 * as interrupted, which stays the honest ending for that case, for
 * runs still in "starting" (their agent may never have spawned), and
 * for drivers with no attach. Runner-executed runs are not here on
 * purpose: the machine running them outlives this process and reports
 * when it is done.
 *
 * This assumes the single-process deployment the event bus already
 * assumes; with two servers sharing a database, both boots would try
 * to attach to the same session, and one's close would race the
 * other's run.
 */
export async function recoverInterruptedRuns(ctx: AppContext): Promise<void> {
  await adoptOrphanedRuns(ctx);

  await sweepStrandedMessages(ctx);

  /**
   * Runs that never started go back on the queue. Their run.execute
   * job died with the old process when pg-boss had already handed it
   * out (the claim expires without a retry), so without this the row
   * would wait on a job that never comes. When the original job is
   * still sitting in the queue this sends a duplicate, which
   * executeRun's atomic claim turns into a no-op.
   */
  await requeueWaitingRuns(ctx);
}

/**
 * Takes over every server run nobody is driving, and follows each into
 * its sandbox or closes it. On boot, on the reap schedule, and when a
 * shutting down server announces a release.
 *
 * Only orphans. A run with a live lease (run-ownership.ts) is another
 * server's, still being driven, and is left alone: before the lease, a
 * machine booting beside a live one took over every run the live one
 * held, which put two loops on one agent. Each adoption is a compare
 * and set on the stale lease, so two servers sweeping at once split the
 * orphans between them rather than both taking all.
 *
 * Both boards. A swarm's runs are a process's in exactly the way a
 * card's are (the exec stream, the abort handle, the stdin channel all
 * live in its memory), so losing their process strands them the same
 * way and leaving them out would mean a swarm run marked running
 * forever, with its swarm waiting on a settlement that can never
 * arrive.
 */
export async function adoptOrphanedRuns(ctx: AppContext): Promise<{ resumed: number; closed: number }> {
  if (ctx.draining) return { resumed: 0, closed: 0 };
  const orphans = await orphanedRuns(ctx);
  // The web half of a split deployment drives no runs, orphans
  // included: Fly may suspend it, and a run it held would be stranded.
  // But the reap schedule is one pg-boss job shared by every process,
  // and the web app wins it as often as a worker does; a pass that
  // found orphans and kept quiet would leave them waiting for a pass a
  // worker wins. So it announces each one the way a shutting down
  // server does, and the workers adopt on hearing it.
  if (!drivesRuns(ctx.env)) {
    for (const orphan of orphans) ctx.bus.emitRunControl({ runId: orphan.id, action: "released" });
    if (orphans.length > 0) console.warn(`announced ${orphans.length} orphaned run(s) for a worker to adopt`);
    return { resumed: 0, closed: 0 };
  }

  let closed = 0;
  let resuming = 0;
  for (const orphan of orphans) {
    if (ctx.draining) break;
    if (!(await adoptRun(ctx, orphan.id))) continue; // another server got there first
    // From here the run is held and heartbeated by this process, so
    // nothing below may leave without either resuming it or letting it
    // go: a throw that kept the hold would keep every other server off
    // a run nobody is driving, for as long as this process lives.
    let sandbox: typeof sandboxes.$inferSelect | undefined;
    let resumeDriver: SandboxDriver | undefined;
    try {
      // The sandbox is found through the run's own link, never by
      // external id: sandboxes has no unique index on external_id, so a
      // name lookup could hand back another row for the same sprite.
      sandbox =
        orphan.status === "running" && orphan.sandboxId
          ? (await ctx.db.select().from(sandboxes).where(eq(sandboxes.id, orphan.sandboxId)).limit(1))[0]
          : undefined;
      if (sandbox) {
        try {
          resumeDriver = driverForSandbox(ctx.drivers, sandbox, ctx);
        } catch (err) {
          console.warn(`run ${orphan.id} cannot resume:`, err);
          resumeDriver = undefined;
        }
      }
    } catch (err) {
      console.error(`could not look up the sandbox of orphaned run ${orphan.id}:`, err);
      ctx.analytics?.captureException(err, orphan.startedBy, orphan.organizationId, {
        run_id: orphan.id,
        source: "resume_interrupted_lookup",
      });
      // Let go rather than close: the lookup failing usually means the
      // database is unwell, and the close would fail the same way. The
      // lease lapses and the next sweep, here or elsewhere, tries again.
      releaseRun(ctx, orphan.id);
      continue;
    }
    if (!sandbox || !resumeDriver?.attach) {
      try {
        await failRunAsInterrupted(ctx, orphan);
      } finally {
        releaseRun(ctx, orphan.id);
      }
      closed += 1;
      continue;
    }
    resuming += 1;
    /**
     * Fire and forget: a resume lasts as long as the agent does, and
     * boot must not wait behind it. Every failure inside falls back to
     * the interrupted close, whose compare-and-set means a resume that
     * already finished cannot be clobbered.
     */
    void resumeInterruptedRun(ctx, orphan, sandbox, resumeDriver)
      .catch(async (err) => {
        console.error(`could not resume run ${orphan.id} after the restart:`, err);
        ctx.analytics?.captureException(err, orphan.startedBy, orphan.organizationId, {
          run_id: orphan.id,
          source: "resume_interrupted",
        });
        try {
          await failRunAsInterrupted(ctx, orphan);
        } catch (inner) {
          console.error(`could not close run ${orphan.id} as interrupted either:`, inner);
          ctx.analytics?.captureException(inner, orphan.startedBy, orphan.organizationId, {
            run_id: orphan.id,
            source: "resume_interrupted_close",
          });
        }
      })
      .finally(() => releaseRun(ctx, orphan.id));
  }
  if (closed > 0) {
    console.warn(`closed ${closed} run(s) whose server went away`);
  }
  if (resuming > 0) {
    console.warn(`reattaching to ${resuming} run(s) still working in their sandboxes`);
  }
  return { resumed: resuming, closed };
}

/**
 * Closes one orphaned run as interrupted: transcript line, terminal
 * status, stream close, parked message delivery, gate re-check.
 * Compare-and-set on the status, because the paths that reach here can
 * race a run that finished or was cancelled while recovery deliberated,
 * and the loser must change nothing.
 */
/**
 * Whether a run's agent never started: it was never exec'd, and nothing
 * but the executor's own lines (system lines, the prompt it writes as a
 * user line) is in its transcript. Both, the way reapStalledRuns reads a
 * stall, so a run from before the stamp existed is not mistaken for one.
 */
async function agentNeverStarted(ctx: AppContext, run: typeof agentRuns.$inferSelect): Promise<boolean> {
  if (run.agentStartedAt) return false;
  const [spoke] = await ctx.db
    .select({ id: runEvents.id })
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, run.id),
        sql`not (${runEvents.type} = 'message' and ${runEvents.payload} ->> 'role' in ('system', 'user'))`,
      ),
    )
    .limit(1);
  return !spoke;
}

async function failRunAsInterrupted(
  ctx: AppContext,
  run: typeof agentRuns.$inferSelect,
  given?: { error: string; transcript: string; fault: RunFault },
): Promise<void> {
  // A restart is Bento's either way, so neither is billed. Only the one
  // before the agent started is handed back as a sandbox blip, because
  // nothing ran; one that ended a working agent is the planner's to judge.
  const how = given ?? ((await agentNeverStarted(ctx, run))
    ? {
        error: `${RESTART_BEFORE_AGENT_PREFIX}, so no agent ran.`,
        transcript: "Bento restarted before the agent started, so the run ended here. Nothing was changed. Try the run again.",
        fault: "bento" as const,
      }
    : {
        error: "interrupted by a server restart",
        transcript: "Bento restarted while this run was working, so the run ended here. Send a message to pick up where it left off.",
        fault: "bento" as const,
      });
  const billable = isBillable({ ok: false, fault: how.fault });
  const [closed] = await ctx.db
    .update(agentRuns)
    .set({
      status: "failed",
      endedAt: new Date(),
      error: how.error,
      // The column the team's hours and a swarm's spend read. Left at its
      // default, a run the reaper closed before any agent ran was counted.
      billable,
    })
    .where(and(eq(agentRuns.id, run.id), inArray(agentRuns.status, ["starting", "running"])))
    .returning({ id: agentRuns.id });
  if (!closed) return;
  // The third terminal path: an orphan the restart could not resume.
  // Without this its grant would outlive it until the TTL.
  await revokeRunGrant(ctx, run.id);

  // Behind the compare-and-set on purpose: only the path that actually
  // closed the run announces it. A resumed run is still working, and
  // its own finish announces later; announcing here for every orphan
  // would have billed runs that never ended. Every way here is Bento's
  // or the sandbox's failure, so none of them is announced for billing.
  await announceRunFinished(ctx, run.id, "failed", billable);

  await appendRunEvent(ctx, run.id, {
    type: "message",
    role: "system",
    text: how.transcript,
  });
  // Any stream that reconnected before recovery ran is waiting live;
  // this lets it close the way a normal finish would.
  ctx.bus.emitRunDone(run.id, "failed");

  /**
   * The rest is the board's, and the two differ. A card announces the
   * run on its own card, hands the messages that were waiting to the
   * next run, tells Slack, and re-evaluates its gate. A swarm has one
   * answer for all of it: enqueue a tick, and let the reconciler decide
   * what an interrupted run means for the plan.
   *
   * The subject is read rather than reconstructed here, and a run whose
   * references have gone (a deleted card, a deleted swarm) still ends:
   * the status above is already written, and there is nothing left to
   * tell.
   */
  const subject = await describeRunSubject(ctx, run).catch(() => null);
  if (!subject) {
    /*
     * Its swarm is still there to tell when only something the subject
     * reads went (its profile, its project's checkout rows): a tick
     * reads the swarm's rows, not the run's, and without it the run's
     * end went unheard and the swarm waited on a run that was over. A
     * swarm that is gone too makes this a tick that finds nothing.
     */
    if (run.swarmId) await enqueueSwarmTick(ctx, run.swarmId);
    return;
  }
  subject.emitBoard("failed");
  if (subject.kind === "pipeline") {
    await requeueUndelivered(ctx.db, run.id);
    await deliverQueuedMessage(ctx, run.id);
    await queueRunFinishedSlack(ctx, run.id);
  } else {
    await requeueUndeliveredNodeMessages(ctx.db, run.id);
  }
  await subject.settle(ctx);
}

/**
 * Minutes a run may go without a single transcript line before its
 * agent has spoken, after which it is closed as stalled.
 *
 * Longer than anything the executor legitimately does in silence before
 * an agent starts: a repository's setup command is the longest such step
 * and is capped at twenty minutes (SETUP_TIMEOUT_MS in repo-setup.ts),
 * and it says it is starting before it goes quiet.
 */
export const STALLED_RUN_MIN = 30;

/**
 * The stall sentence, plus where the run had got to.
 *
 * The prefix is what the infra rules match, so it stays the opening.
 * The rest is the stage: whether the agent had been exec'd, and the
 * last line the executor managed to write. A checkpoint listing or a
 * session listing that never answers leaves no exception of its own,
 * and without this the reaper's record says only that the run was quiet.
 */
function stalledRunError(lastLine: string | null, agentStarted: boolean): string {
  const where = agentStarted
    ? "The agent had been started and had not reported anything."
    : "The agent had not been started yet.";
  const stage = lastUpdate(lastLine);
  return `${SANDBOX_STALLED_AGENT_PREFIX}, so no agent ran. ${where}${stage}`;
}

function stalledRunTranscript(lastLine: string | null): string {
  return `The sandbox stopped responding before the agent started, so the run ended here.${lastUpdate(lastLine)} Nothing was changed. Try the run again.`;
}

function lastUpdate(lastLine: string | null): string {
  const text = lastLine?.trim().replace(/\s+/g, " ");
  if (!text) return "";
  return ` The last update was: ${text.slice(0, 240)}`;
}

/** Whether this CLI says nothing until it exits (dsh), by its adapter. */
function isTextModeCli(cli: string): boolean {
  try {
    return !announcesLaunchOnFirstEvent(getAdapter(cli as Parameters<typeof getAdapter>[0]));
  } catch {
    return false;
  }
}

/**
 * Closes server runs that stalled before their agent ever said anything.
 *
 * A run's handler can hang inside a sandbox call that never answers (a
 * Modal exec or filesystem call after a provider fallback was the case
 * that found this), and nothing else would ever end it. pg-boss expires
 * the run.execute job after fifteen minutes but cannot stop the promise,
 * and the retry correctly does nothing, because the same early return is
 * what keeps a fifty minute agent from being started twice. Boot recovery
 * only runs on boot. So the row sat "running" for the full run timeout,
 * and a swarm planner stranded this way held the swarm's one planner
 * slot the whole time, so nothing the swarm did could be decided.
 *
 * Only a run whose agent has not produced a single event: every line in
 * its transcript is one the executor wrote itself, a system line or the
 * person's prompt it opens with (`sayAsUser`; no agent writes a user
 * line). An agent that has started and then gone quiet is a different
 * case, and usually a long command: the watchdog's thresholds and the
 * run timeout are its clocks.
 *
 * A text-mode agent (dsh) says nothing until it exits, so for one of
 * those `agentStartedAt` (stamped as the agent is exec'd) is the agent
 * working, not a stall, and the run is left to the run timeout.
 *
 * The stall is measured from the run's last line, or from its start when
 * it has none, in the database's own clock.
 *
 * Closed as the sandbox's failure, so it is not billed, and with
 * SANDBOX_STALLED_AGENT_PREFIX, which is on the infra failure list, so
 * the coordinator also restarts a stalled leaf or planner the way it
 * restarts any run whose sandbox failed before the agent started.
 */
export async function reapStalledRuns(ctx: AppContext, stallMin: number = STALLED_RUN_MIN): Promise<string[]> {
  const candidates = await ctx.db
    .select({
      run: agentRuns,
      cli: agentProfiles.cli,
      lastLine: sql<string | null>`(
        select ${runEvents.payload} ->> 'text'
        from ${runEvents}
        where ${runEvents.runId} = ${agentRuns.id}
        order by ${runEvents.ts} desc, ${runEvents.seq} desc
        limit 1
      )`,
    })
    .from(agentRuns)
    .leftJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
    .where(
      and(
        eq(agentRuns.executor, "server"),
        inArray(agentRuns.status, ["starting", "running"]),
        sql`not exists (
          select 1 from ${runEvents}
          where ${runEvents.runId} = ${agentRuns.id}
            and not (${runEvents.type} = 'message' and ${runEvents.payload} ->> 'role' in ('system', 'user'))
        )`,
        sql`coalesce(
          (select max(${runEvents.ts}) from ${runEvents} where ${runEvents.runId} = ${agentRuns.id}),
          ${agentRuns.startedAt},
          ${agentRuns.queuedAt}
        ) < now() - make_interval(mins => ${stallMin})`,
      ),
    );

  const closed: string[] = [];
  for (const { run, cli, lastLine } of candidates) {
    // A text-mode agent that was exec'd is working, however quiet.
    if (run.agentStartedAt && cli && isTextModeCli(cli)) continue;
    // A handler that is still waiting on the sandbox, here or on another
    // machine, finds the run closed at its next compare and set (the
    // move to running, and the read just before the agent is spawned)
    // and stops there. One that already spawned in this process is
    // aborted; its own close then loses the compare and set below.
    const agentStarted = run.agentStartedAt !== null;
    requestRunAbort(ctx, run.id);
    await failRunAsInterrupted(ctx, run, {
      error: stalledRunError(lastLine, agentStarted),
      transcript: stalledRunTranscript(lastLine),
      fault: "sandbox",
    });
    closed.push(run.id);
    ctx.analytics?.captureException(
      new Error(
        `run ${run.id} stalled before its agent started, ${agentStarted ? "after the agent was exec'd" : "before the agent was exec'd"}`,
      ),
      run.startedBy,
      run.organizationId,
      {
        run_id: run.id,
        source: "run_stalled",
        role: run.role,
        agent_started: agentStarted,
        run_status: run.status,
        ...(run.sandboxProvider ? { sandbox_provider: run.sandboxProvider } : {}),
        ...(lastLine ? { last_line: lastLine.slice(0, 500) } : {}),
      },
    );
  }
  if (closed.length > 0) console.warn(`closed ${closed.length} run(s) that stalled before their agent started`);
  return closed;
}

async function sandboxConfirmedDown(driver: SandboxDriver, handle: SandboxHandle): Promise<boolean> {
  if (!driver.running) return false;
  try {
    return !(await driver.running(handle));
  } catch {
    return false;
  }
}

/** Minutes a running agent may go without a transcript line before its machine is asked whether it is still up. */
export const QUIET_RUN_CHECK_MIN = 10;

export const SANDBOX_STOPPED_RUN_ERROR = `${SANDBOX_STOPPED_AGENT_PREFIX}, so the run ended. Run again to continue.`;
const SANDBOX_STOPPED_RUN_TRANSCRIPT =
  "The sandbox stopped while this run was working, so the run ended here. Send a message to pick up where it left off.";

/**
 * Closes running server runs whose machine is no longer up.
 *
 * The run's own loop ends when its sandbox does, unless the provider
 * stops answering without closing the connection: a Docker VM that
 * froze and restarted left a swarm planner "running" for fifteen hours,
 * holding the swarm's planner slot while three finished reports waited.
 * Only quiet runs are asked about, and only a provider that answered
 * "stopped" or "gone" closes one; a lookup that fails is no answer.
 *
 * Closed the way a restart closes a run whose agent had started, so a
 * swarm's coordinator wakes a fresh planner, or tells the planner about
 * a worker, as it does after a reboot.
 */
export async function reapRunsWithStoppedSandbox(
  ctx: AppContext,
  quietMin: number = QUIET_RUN_CHECK_MIN,
): Promise<string[]> {
  const candidates = await ctx.db
    .select({ run: agentRuns, sandbox: sandboxes })
    .from(agentRuns)
    .innerJoin(sandboxes, eq(sandboxes.id, agentRuns.sandboxId))
    .where(
      and(
        eq(agentRuns.executor, "server"),
        eq(agentRuns.status, "running"),
        sql`coalesce(
          (select max(${runEvents.ts}) from ${runEvents} where ${runEvents.runId} = ${agentRuns.id}),
          ${agentRuns.agentStartedAt},
          ${agentRuns.startedAt}
        ) < now() - make_interval(mins => ${quietMin})`,
      ),
    );

  const closed: string[] = [];
  for (const { run, sandbox } of candidates) {
    let up: boolean;
    try {
      const driver = driverForSandbox(ctx.drivers, sandbox, ctx);
      if (!driver.running) continue;
      up = await driver.running({
        externalId: sandbox.externalId,
        provider: driver.provider,
        workdir: sandbox.workdir,
        ...(sandbox.imageRef ? { imageRef: sandbox.imageRef } : {}),
      });
    } catch (err) {
      console.warn(`could not ask whether the sandbox of run ${run.id} is up:`, err);
      continue;
    }
    if (up) continue;
    // Closed first, so the holder's loop, once the abort ends it, loses
    // the compare and set rather than recording a cancel.
    await failRunAsInterrupted(ctx, run, { error: SANDBOX_STOPPED_RUN_ERROR, transcript: SANDBOX_STOPPED_RUN_TRANSCRIPT, fault: "sandbox" });
    requestRunAbort(ctx, run.id);
    closed.push(run.id);
    ctx.analytics?.captureException(new Error(`run ${run.id} outlived its sandbox`), run.startedBy, run.organizationId, {
      run_id: run.id,
      source: "run_sandbox_stopped",
      role: run.role,
      provider: sandbox.provider,
    });
  }
  if (closed.length > 0) console.warn(`closed ${closed.length} run(s) whose sandbox had stopped`);
  return closed;
}

/**
 * Minutes a server run may sit queued before its run.execute job is
 * presumed lost and sent again.
 *
 * Longer than any wait for a free run worker a deployment ordinarily
 * has, so the common case sends nothing, and short against a swarm
 * that would otherwise wait for a reboot.
 */
export const QUEUED_RUN_REQUEUE_MIN = 10;

/**
 * Sends run.execute again for server runs that have sat queued too long.
 *
 * A queued row is only a run once a job carries it, and a job can be
 * lost: a send that failed after its transaction committed, a job that
 * pg-boss expired or archived while every worker was busy. Boot used to
 * be the only place that asked again (requeueWaitingRuns), so such a
 * run waited for the next deploy, and a swarm whose planner or worker
 * it was waited with it: an active run holds the planner's slot and the
 * swarm's ceiling alike.
 *
 * Safe to send twice. executeRun claims the run with a compare and set
 * from queued to starting, so of every job carrying one run exactly one
 * runs the agent, and the rest read a run that is no longer queued and
 * stop. Measured on the database's clock, against its own queued_at.
 */
export async function requeueStrandedRuns(
  ctx: AppContext,
  afterMin: number = QUEUED_RUN_REQUEUE_MIN,
): Promise<string[]> {
  const stranded = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.executor, "server"),
        eq(agentRuns.status, "queued"),
        sql`${agentRuns.queuedAt} < now() - make_interval(mins => ${afterMin})`,
      ),
    );
  for (const row of stranded) await enqueueRun(ctx, row.id);
  if (stranded.length > 0) console.warn(`sent ${stranded.length} run(s) that had waited queued with no worker on them again`);
  return stranded.map((row) => row.id);
}

/**
 * Follows a run into its sandbox after a restart: the agent process
 * kept working while this server was away, so the run's stream, abort
 * handle, and live stdin are rebuilt around the surviving session and
 * the run finishes the way it would have.
 *
 * Everything provisioning-shaped is skipped on purpose. The process
 * already carries its environment and working directory, so resolving
 * credentials here would add nothing except a fresh way to fail: a
 * secret rotated during the deploy must not kill a run that never
 * needed to read it again. No snapshot either; the pre-run checkpoint
 * was taken in the run's first life.
 */
async function resumeInterruptedRun(
  ctx: AppContext,
  run: typeof agentRuns.$inferSelect,
  sandbox: typeof sandboxes.$inferSelect,
  driver: SandboxDriver,
): Promise<void> {
  if (run.sandboxExecution && !executionMatchesSandbox(run.sandboxExecution, sandbox)) {
    await failRunAsInterrupted(ctx, run);
    return;
  }
  const subject = await describeRunSubject(ctx, run);
  const { profile, repoRows } = subject;

  const emitBoard = (status: string) => subject.emitBoard(status);
  const branch = subject.branch;
  const publisher = await githubConnectionFor(ctx, subject.organizationId);
  const adapter = getAdapter(profile.cli);

  const handle: SandboxHandle = {
    externalId: sandbox.externalId,
    provider: driver.provider,
    workdir: sandbox.workdir,
  };
  // Resume only exists for drivers with attach, whose publish path
  // exports bundles through the handle, so worktreePath is never read.
  const prepared: PreparedRepository[] = repoRows.map((r) => ({
    name: r.name,
    localPath: r.localPath,
    worktreePath: "",
  }));

  // The sandbox still holds the config files and their gateway token
  // from the run's first life, and a proxied run's environment holds
  // the same token in place of its keys; nothing is re-provisioned. So
  // the flags are reproduced from whether a grant exists (never
  // re-minted, or the token in the sandbox would stop matching), and
  // the grant is extended to cover the rest of the budget, for its
  // servers and its model calls alike. A grant revoked or expired
  // during the outage stays dead, and the run's tools and model calls
  // answer 404, which is honest.
  const grantUses = await runGrantUses(ctx, run.id);
  const grantServers = adapter.mcp ? grantUses?.serverIds ?? [] : [];
  const mcpArgs = grantServers.length > 0 ? adapter.mcp?.extraArgs?.() ?? [] : [];

  const { argv, live, liveChannel, wire, workdir } = await buildRunCommand(ctx, {
    driver,
    subject,
    adapter,
    prepared,
    handle,
    // The process consumed its prompt in its first life; re-sending it
    // would replay the whole task as a new user turn.
    sendInitialPrompt: false,
    mcpArgs,
    // Reproduced from the grant, never re-decided: a resumed run has to
    // be told exactly what its first life was told, or the two halves
    // of one session disagree about what tools exist.
    cardTools: grantServers.includes(BENTO_SERVER_ID),
    ...(run.personalAccountId && profile.cli === "pi" && grantUses?.modelCredentials.includes("BENTO_PERSONAL_CODEX")
      ? { credentials: { BENTO_PERSONAL_PROVIDER: "openai-codex" } } : {}),
  });

  // What is left of the run's budget, not a fresh one: the agent has
  // been running since startedAt, deploy or no deploy. The floor gives
  // a run near its limit a minute to reach a result event.
  const timeoutMs = Math.max(
    60_000,
    ctx.env.BENTO_RUN_TIMEOUT_MIN * 60_000 - (run.startedAt ? Date.now() - run.startedAt.getTime() : 0),
  );
  if (grantUses && (grantServers.length > 0 || grantUses.modelCredentials.length > 0)) {
    await extendRunGrant(ctx, run.id, timeoutMs + 60 * 60_000);
  }

  // Attach before touching shared state or the transcript, so a failed
  // attach leaves no misleading "reattached" line and no stale abort
  // handle behind.
  const controller = new AbortController();
  // Docker's detached exec records every output line under a stable run
  // key. Start after the last event this server committed, so a deploy
  // neither loses lines nor duplicates Poolside output (which has no
  // native event ids). The prior events still inform the outcome when
  // the CLI's result was committed just before the restart.
  const durableEvents = driver.provider === "docker"
    ? (await ctx.db.select({ payload: runEvents.payload }).from(runEvents)
        .where(eq(runEvents.runId, run.id)).orderBy(asc(runEvents.seq)))
        .map((row) => row.payload as AgentEvent & { sandboxCursor?: number })
        .filter((event) => typeof event.sandboxCursor === "number")
    : [];
  const afterCursor = Math.max(0, ...durableEvents.map((event) => event.sandboxCursor ?? 0));
  /**
   * Retried, because a rejection is "could not ask", not "no session":
   * boot often races the same network or platform hiccup that caused
   * the restart, and giving up on the first failed API call closed runs
   * whose agents were alive and still working. Those agents' messages
   * were produced into a transcript nobody was writing, which the user
   * met as an agent gone dark until they pinged it. Null stays
   * conclusive and is never retried.
   */
  const attach = async () => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await driver.attach!(handle, argv, {
          sessionKey: run.id,
          ...(run.sandboxExecution ? { execution: run.sandboxExecution } : {}),
          onExecution: (identity) => recordSandboxExecution(ctx, run.id, sandbox, identity, "attach"),
          afterCursor,
          timeoutMs,
          signal: controller.signal,
          ...(liveChannel ? { stdin: liveChannel } : {}),
        });
      } catch (err) {
        if (attempt >= 2) throw err;
        console.warn(`attach to run ${run.id} failed (attempt ${attempt + 1}), retrying:`, err);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    }
  };
  const stream = await attach();
  if (!stream) {
    liveChannel?.end();
    await failRunAsInterrupted(ctx, run);
    return;
  }

  // The cancel route may have fired between boot and here, aborting a
  // controller that was not registered yet and marking the row. The
  // abort tells the driver to stop the process it just reconnected;
  // draining the stream lets that kill conclude.
  const [current] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, run.id));
  if (!current || current.status !== "running") {
    controller.abort();
    liveChannel?.end();
    for await (const chunk of stream) {
      if (chunk.kind === "exit") break;
    }
    return;
  }

  ctx.running.set(run.id, controller);

  /**
   * Nothing is provisioned here, so the provider the run recorded when
   * it provisioned stands. A run that provisioned before the column
   * existed has none, and the machine just reattached to is the one
   * its agent is in, so its driver is the answer. Best effort: a run
   * that cannot record it still has its agent.
   */
  if (!run.sandboxProvider) {
    await ctx.db
      .update(agentRuns)
      .set({ sandboxProvider: driver.provider })
      .where(and(eq(agentRuns.id, run.id), isNull(agentRuns.sandboxProvider)))
      .catch((err) => console.warn(`could not record the sandbox provider of resumed run ${run.id}:`, err));
  }

  const sayAsUser = (text: string) =>
    appendRunEvent(ctx, run.id, { type: "message", role: "user", text });
  const saySystem = (text: string) =>
    appendRunEvent(ctx, run.id, { type: "message", role: "system", text });

  let liveSession: LiveConversationHandle | null = null;
  let lastTurnInterrupted = false;
  // The same conversation the first life had, for the reason the first
  // run attaches one: it is what ends the process.
  if (live && liveChannel && wire) {
    const conversation = withTurnPush(ctx, run.id, subject, await liveConversationFor(ctx, subject, driver), {
      publisher, branch, repoRows, prepared, handle, driver, say: saySystem,
    });
    liveSession = attachLiveConversation({
      runId: run.id,
      wire,
      liveChannel,
      conversation: conversation ?? headlessConversation(),
      holdUntil: Date.now() + timeoutMs - HOLD_MARGIN_MS,
      mayEnd: () => confirmRunOwnership(ctx, run.id),
      sayAsUser,
      saySystem,
      sayAsked: (questionId, asked) => sayAsked(ctx, run.id, questionId, asked),
      onTurnState: (state) => ctx.bus.emitRunTurn(run.id, state),
    });
    if (conversation) {
      ctx.liveInputs.set(run.id, {
        delivery: live.delivery,
        deliver: liveSession.deliver,
        ...(interruptible(subject) ? { interrupt: interruptOrStop(ctx, run.id, liveSession) } : {}),
        waiting: liveSession.waiting,
        close: liveSession.dispose,
        pump: liveSession.pump,
      });
    }
  }
  const onTurnFinished = async (ok: boolean, interrupted = false) => {
    if (!liveSession) return;
    await liveSession.onTurnFinished(ok, interrupted);
  };
  // As in executeRun: an adoption elsewhere clears the hold timer here
  // so this side never closes stdin under the new owner.
  ownershipOf(ctx).onDisown.set(run.id, () => liveSession?.detach());

  // A durable Docker replay starts after the last committed event. If
  // that event completed a live turn just before the deploy, rebuild
  // the conversation's idle/delivery state from it as well as the
  // transcript. confirmDelivered is safe when the old process already
  // performed it.
  const lastCommittedResult = durableEvents.findLast((event) => event.type === "result");
  if (lastCommittedResult?.type === "result" && liveSession) {
    await confirmDelivered(ctx.db, run.id);
    await onTurnFinished(lastCommittedResult.ok);
  }

  /**
   * The agent did not pause for the deploy. Whatever it said between
   * the old process going quiet and this attach reached no transcript:
   * the dying process dropped its events once it was draining, and the
   * sprite's SDK discards the session's history while the attach
   * handshake completes. The CLI's own session record in the sandbox
   * still has those messages, so they are read back and appended now,
   * before a line of the live stream is consumed, where they belong in
   * the order of the conversation.
   *
   * The same ids then guard the live stream. Should the sandbox replay
   * output the transcript already holds (the first life's, or the gap
   * just recovered), the replayed lines are recognized by native id and
   * dropped, so a reattach can only add to the transcript and never
   * repeats it. Snapshot semantics on purpose; see loadPersistedIds.
   * Adapters without recovery get the plain stream, as before.
   */
  const recovery = adapter.sessionRecovery ?? null;
  // Best effort, like the recovery itself: the stream is already
  // attached, and a read that fails here must cost the filter, not the
  // run. Without the set the stream is delivered as it always was, and
  // recovery loads a set of its own, so a failure here costs it
  // nothing but a second attempt at the same query.
  // Docker replays from its durable cursor. Sprite replays its live
  // session and uses the CLI's native ids to close transcript gaps.
  const persisted = recovery && driver.provider !== "docker"
    ? await loadPersistedIds(
        ctx, recovery,
        subject.kind === "pipeline" ? subject.feature.id : run.id,
        subject.kind === "pipeline" ? "feature" : "run",
      ).catch((err: unknown) => {
        console.warn(`could not load the transcript's ids for run ${run.id}; delivering the stream unfiltered:`, err);
        return null;
      })
    : null;
  if (recovery && run.cliSessionId && driver.provider !== "docker") {
    await recoverMissedMessages(ctx, {
      driver,
      handle,
      adapter,
      ...(subject.kind === "pipeline" ? { featureId: subject.feature.id } : {}),
      runId: run.id,
      sessionId: run.cliSessionId,
      cwd: workdir,
      ...(persisted ? { seen: persisted } : {}),
    });
  }

  emitBoard("running");
  await saySystem("Bento restarted and reattached to the agent still working in the sandbox.");

  let result;
  try {
    result = await runAgent({
      adapter,
      argv,
      exec: () => taggedSandboxExec(stream),
      initialEvents: durableEvents,
      onDelta: (delta) => ctx.bus.emitRunDelta(run.id, delta),
      ...(wire && liveChannel ? { readLine: (line: string) => readLiveLine(ctx, run.id, wire, liveChannel, line, () => liveSession) } : {}),
      onEvent: recordingRun(async (event, cursor) => {
        // A draining process only consumes: its successor has the run.
        // So does one whose run another server adopted.
        if (yielded(ctx, run.id)) return;
        // The session started in the run's first life, and that life
        // wrote the marker. An init here is the sandbox replaying it.
        if (event.type === "init") return;
        if (recovery && persisted && isPersisted(recovery, persisted, event)) return;
        await appendRunEvent(ctx, run.id, withDockerCursor(withTrustedCost(profile.cli, profile.model, event), cursor));
        if (event.type === "result") {
          lastTurnInterrupted = event.interrupted === true;
          await confirmDelivered(ctx.db, run.id);
          if (subject.kind === "swarm") await confirmSwarmMessagesDelivered(ctx.db, run.id);
          await onTurnFinished(event.ok, event.interrupted === true);
        }
        const spoken = runOutputPreview(event);
        if (spoken) subject.emitOutput(spoken);
      }),
    });
  } catch (err) {
    ctx.running.delete(run.id);
    ctx.liveInputs.delete(run.id);
    liveSession?.dispose();
    endStdinUnlessDisowned(ctx, run.id, liveChannel);
    await closeQuestions(ctx, run.id, liveSession);
    // The next boot reattaches; this process just leaves quietly. A run
    // another server adopted is that server's to end.
    if (yielded(ctx, run.id)) return;
    if (controller.signal.aborted) {
      await markCancelled(ctx, run.id);
      emitBoard("cancelled");
      return;
    }
    reportExecFailure(ctx, run.id, subject, err);
    await finishRun(ctx, run.id, { ok: false, error: execFailureReason(ctx, err), fault: execFailureFault(err) }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }
  ctx.running.delete(run.id);
  ctx.liveInputs.delete(run.id);
  liveSession?.dispose();
  endStdinUnlessDisowned(ctx, run.id, liveChannel);
  await closeQuestions(ctx, run.id, liveSession);

  if (yielded(ctx, run.id)) return;
  if (controller.signal.aborted) {
    await markCancelled(ctx, run.id);
    emitBoard("cancelled");
    return;
  }

  await settleAgentResult(ctx, {
    driver,
    runId: run.id,
    subject,
    repoRows,
    prepared,
    handle,
    branch,
    publisher,
    argv,
    result,
    emitBoard,
    endedInterrupted: lastTurnInterrupted,
  });
}

/**
 * Runs that never started go back on the queue; see the caller's
 * comment for why their jobs are gone.
 */
async function requeueWaitingRuns(ctx: AppContext): Promise<void> {
  const parked = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.executor, "server"), eq(agentRuns.status, "queued")));
  for (const row of parked) {
    await enqueueRun(ctx, row.id);
  }
}

export async function registerJobs(ctx: AppContext): Promise<void> {
  /**
   * Requests addressed to whichever process drives a run (a cancel, a
   * nudge that messages are parked, a release by a shutting down
   * server) arrive here from the bus, this process's own routes
   * included. See run-ownership.ts.
   */
  // One sweep at a time, however many releases arrive together.
  const adopt = coalesced(async () => {
    await adoptOrphanedRuns(ctx);
  });
  ctx.bus.onRunControl((control) =>
    handleRunControl(ctx, control, {
      adopt,
      // The tick runs here, in the process that holds the planner's
      // session, so deliverPlannerWake finds it waiting and writes the
      // wake in. The swarm row lock inside the tick serializes it with
      // any tick the queue is running elsewhere.
      tickHeldPlanner: async (runId) => {
        const [run] = await ctx.db.select({ swarmId: agentRuns.swarmId }).from(agentRuns).where(eq(agentRuns.id, runId)).limit(1);
        if (run?.swarmId) await tickSwarm(ctx, run.swarmId);
      },
    }),
  );

  await ctx.boss.createQueue("run.execute");
  await ctx.boss.createQueue("gate.evaluate");
  await ctx.boss.createQueue("runner.reap");
  await registerSandboxOperationReconciliation(ctx);
  await ctx.boss.createQueue(REAP_SANDBOX_QUEUE);
  /**
   * The swarm reconciler's queue, keyed by swarm.
   *
   * "short" plus a singleton key of the swarm id is what makes a burst
   * of events one tick: while a tick for a swarm is waiting to be
   * picked up, another send for the same swarm creates no second job.
   * A tick that is already running does not swallow the next one, so an
   * event that arrives mid tick still gets read.
   */
  await ctx.boss.createQueue(SWARM_TICK_QUEUE, { name: SWARM_TICK_QUEUE, policy: "short" });
  /**
   * The merge queue's own queue. "short" with the landing's id as the
   * key, so a landing that is already waiting is not queued twice; one
   * at a time within a swarm is the partial unique index's job and not
   * this one's.
   */
  await ctx.boss.createQueue(SWARM_LAND_QUEUE, { name: SWARM_LAND_QUEUE, policy: "short" });
  // Pushes of a swarm's branches to GitHub. "short" keyed by what is
  // pushed, so a push already waiting is not queued twice.
  await ctx.boss.createQueue(SWARM_PUSH_QUEUE, { name: SWARM_PUSH_QUEUE, policy: "short" });
  await ctx.boss.createQueue(SWARM_START_OVER_QUEUE, { name: SWARM_START_OVER_QUEUE, policy: "short" });
  await ctx.boss.createQueue(HIBERNATE_SANDBOX_QUEUE);
  await ctx.boss.createQueue(MODAL_SWEEP_QUEUE);

  await recoverInterruptedRuns(ctx);
  /**
   * Landings the previous process was holding.
   *
   * A row that says "landing" with nothing behind it is the one state
   * the merge queue cannot leave on its own: the index refuses a second
   * row in flight for that swarm, so nothing else in it can land until
   * this one is finished. Re-running a landing is safe by construction,
   * because the branch is moved before the row is written and a branch
   * that already has the work reads as landed with no commits.
   *
   * Before the ticks, so a swarm's first tick after a restart reads a
   * queue that is being drained rather than one stuck at its front.
   */
  const claimed = await resumeClaimedLandings(ctx);
  if (claimed > 0) console.log(`resumed ${claimed} landing(s) a restart left claimed`);
  /**
   * Pushes a restart left waiting. The worker starts on first use, so
   * without this a branch queued for GitHub before a deploy would wait
   * for the next push anyone happened to ask for.
   */
  if ((await ctx.boss.getQueueSize(SWARM_PUSH_QUEUE, { before: "active" })) > 0) await ensureSwarmPushWorker(ctx);
  /**
   * Every swarm that is still working gets one tick, after recovery
   * rather than before it: the tick reads the runs, and it should read
   * them once the previous process's have been closed or reattached
   * rather than while they still say they are running.
   *
   * This is also what starts the tick worker, through the same door
   * every other tick uses. A deployment with no swarm in flight
   * enqueues nothing and so registers nothing.
   */
  const ticked = await tickAllLiveSwarms(ctx);
  if (ticked > 0) console.log(`queued a tick for ${ticked} live swarm(s)`);

  /**
   * A second look once every lease that was live at boot has had time
   * to lapse. Boot recovery adopts only runs nobody is driving, and a
   * process that was killed outright (no release) still holds a fresh
   * lease for up to RUN_LEASE_MS after it died; without this its runs
   * would wait for the reap schedule's next pass.
   */
  setTimeout(() => {
    adoptOrphanedRuns(ctx).catch((err: unknown) => {
      console.warn("the post-boot adoption pass did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { source: "run_adopt" });
    });
  }, RUN_LEASE_MS + RUN_HEARTBEAT_MS).unref();

  /**
   * A finished card's sandbox goes away, because it costs money for as
   * long as it exists and not for as long as it is used.
   *
   * Sequentially rather than in parallel: this is housekeeping, and it
   * should never compete with an agent for the provider's rate limit.
   */
  await ctx.boss.work<{ featureId?: string; swarmId?: string; swarmTaskId?: string }>(REAP_SANDBOX_QUEUE, { batchSize: 1 }, captureJobErrors(ctx.analytics, REAP_SANDBOX_QUEUE, async (jobs) => {
    // One queue, three kinds of machine. Which id the job carries is
    // what says whose it is: a card's, a swarm's own, or the one a
    // leaf's worker was given.
    for (const job of jobs) await runSandboxReapJob(ctx, job.data);
  }));
  await ctx.boss.work<{ sandboxId: string; generation?: number }>(
    HIBERNATE_SANDBOX_QUEUE,
    { batchSize: 1, pollingIntervalSeconds: QUEUE_POLL_SECONDS },
    captureJobErrors(ctx.analytics, HIBERNATE_SANDBOX_QUEUE, async (jobs) => {
      for (const job of jobs) await hibernateSandbox(ctx, job.data.sandboxId, job.data.generation);
    }),
  );
  await ctx.boss.schedule(MODAL_SWEEP_QUEUE, "0 9 * * *");
  await ctx.boss.work(
    MODAL_SWEEP_QUEUE,
    { pollingIntervalSeconds: QUEUE_POLL_SECONDS },
    captureJobErrors(ctx.analytics, MODAL_SWEEP_QUEUE, async () => {
      /*
       * Nightly too, not only at boot: a failed swarm's machine is
       * reaped once its grace has run out, and that has to happen on
       * a server nobody redeploys. First, and each step on its own: the
       * orphan sweep once threw on a swarm machine's tag, and the
       * swarm reap after it never ran on any night.
       */
      const steps: [string, () => Promise<void>][] = [
        ["swarm_reap", () => reapFinishedSwarmSandboxes(ctx)],
        ["card_idle_reap", () => reapIdleCardSandboxes(ctx)],
        ["modal_sweep", () => sweepOrphanModalSandboxes(ctx)],
      ];
      for (const [source, step] of steps) {
        try {
          await step();
        } catch (err) {
          console.warn(`the nightly ${source} step did not finish:`, err);
          ctx.analytics?.captureException(err, null, null, { queue: MODAL_SWEEP_QUEUE, source });
        }
      }
    }),
  );
  /**
   * The sweep catches the cards that finished before any of this
   * existed, and anything the queue gave up on. Deliberately not
   * awaited: reclaiming machines is not worth delaying the server's
   * boot, and it retries on the next start either way.
   */
  void reapFinishedSandboxes(ctx)
    .catch((err: unknown) => {
      console.warn("the sandbox sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "sandbox.sweep" });
    })
    // And cards nobody has touched in days, after the finished ones.
    .then(() => reapIdleCardSandboxes(ctx))
    .catch((err: unknown) => {
      console.warn("the idle card sandbox sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "sandbox.sweep", source: "card_idle_reap" });
    });

  /**
   * One worker per concurrent slot, each taking a single job.
   *
   * A batched worker would fetch N jobs and wait for all of them before
   * fetching more, so one thirty minute agent run would hold the other
   * slots idle. Independent single-job workers free each slot the moment
   * its run finishes. The count is this process's capacity, not a plan
   * limit: hosted Fly raises it, a laptop stays at the default of 4.
   *
   * The workers poll slowly and are woken by enqueueRun instead, so
   * their ids are kept on the context for it. A run queued through a
   * bare boss.send still runs, on the next poll.
   */
  ctx.runWorkers = [];
  for (let slot = 0; slot < runSlots(ctx.env); slot++) {
    const workerId = await ctx.boss.work<{ runId: string }>("run.execute", { batchSize: 1, pollingIntervalSeconds: RUN_WORKER_POLL_SECONDS }, async (jobs) => {
      for (const job of jobs) {
        // A job for a run this process already drives (pg-boss expired
        // the first job and retried it while the agent was still
        // working) returns from executeRun at once, and must not let
        // go of the run on its way out: that would stop the heartbeat,
        // let the lease lapse under a live agent, and have a sweep
        // start a second loop on it. Only the invocation that took the
        // run releases it.
        const heldBefore = ownershipOf(ctx).owned.has(job.data.runId);
        try {
          await executeRun(ctx, job.data.runId);
        } catch (err) {
          // The in-flight draft dies with the run, or it leaks for the
          // life of the process: this catch is the path finishRun never
          // reaches, so nothing downstream clears it.
          ctx.bus.dropRunDraft(job.data.runId);
          console.error(`run.execute ${job.data.runId} failed:`, err);
          ctx.analytics?.captureException(err, null, null, { queue: "run.execute", run_id: job.data.runId });
          throw err;
        } finally {
          // However the run ended, this process no longer holds it, so
          // the heartbeat stops renewing its lease.
          if (!heldBefore) releaseRun(ctx, job.data.runId);
        }
      }
    });
    ctx.runWorkers.push(workerId);
  }

  /**
   * Requeues runs a runner claimed but never reported on, which happens
   * when the machine goes away mid-run. Without this the run sits in
   * "starting" forever and the card's pipeline is stuck.
   */
  await ctx.boss.schedule("runner.reap", "*/5 * * * *");
  await ctx.boss.work("runner.reap", captureJobErrors(ctx.analytics, "runner.reap", async () => {
    await pruneSandboxUsage(ctx);
    const cutoff = new Date(Date.now() - ctx.env.BENTO_RUNNER_CLAIM_TIMEOUT_MIN * 60_000);
    const stale = await ctx.db
      .update(agentRuns)
      .set({ status: "queued", claimedBy: null, claimedAt: null, startedAt: null })
      .where(
        and(
          eq(agentRuns.executor, "runner"),
          eq(agentRuns.type, "pipeline"),
          eq(agentRuns.status, "starting"),
          lt(agentRuns.claimedAt, cutoff),
        ),
      )
      .returning()
      // The update already filtered to the pipeline; this is where that
      // becomes a type, so the loop below reads the card straight off.
      .then((rows) => rows.map(asPipelineRun));
    // Told where the user is looking: a card snapping from "starting"
    // back to "queued" with no explanation reads as a glitch.
    for (const run of stale) {
      await appendRunEvent(ctx, run.id, {
        type: "message",
        role: "system",
        text: "The machine running this stopped reporting, so the run was returned to the queue.",
      });
      const [feature] = await ctx.db.select().from(features).where(eq(features.id, run.featureId));
      if (feature) {
        ctx.bus.emitBoardEvent({
          type: "run_updated",
          projectId: feature.projectId,
          featureId: feature.id,
          runId: run.id,
          status: "queued",
        });
      }
    }
    if (stale.length > 0) {
      console.warn(`requeued ${stale.length} run(s) whose runner went away`);
    }

    // The same question for this server's own runs: one whose handler
    // hung in its sandbox before the agent started. On this schedule
    // rather than a new one, because every scheduled job is a query a
    // poll on a database that should be allowed to sleep.
    await reapStalledRuns(ctx);
    // And runs whose agent started in a machine that has since stopped.
    await reapRunsWithStoppedSandbox(ctx);
    // And runs that never got that far: queued, with their job lost.
    await requeueStrandedRuns(ctx);
    // And runs whose server went away without saying so (a machine Fly
    // suspended or destroyed): their lease has run out, and this
    // process reattaches to their agents.
    await adoptOrphanedRuns(ctx);
  }));

  /**
   * The swarm reconciler's worker is not registered here.
   *
   * It polls at the interactive pace, and most deployments have never
   * started a swarm: a worker every two seconds for a board nobody has
   * opened is the cost this file spent a release removing. It is
   * started by the first tick instead (ensureSwarmTickWorker, which
   * every door goes through) and stopped again when the last swarm
   * settles. The boot path below starts it when there is already
   * something to reconcile.
   */

  // Polled at the interactive pace rather than the slow default: this
  // is what moves a card once its run ends, and one worker every two
  // seconds is cheap where a worker per slot was not.
  await ctx.boss.work<{ featureId: string }>("gate.evaluate", { batchSize: 5, pollingIntervalSeconds: INTERACTIVE_POLL_SECONDS }, async (jobs) => {
    await Promise.all(
      jobs.map(async (job) => {
        try {
          await evaluateFeatureGate(ctx, job.data.featureId);
        } catch (err) {
          console.error(`gate.evaluate ${job.data.featureId} failed:`, err);
          ctx.analytics?.captureException(err, null, null, { queue: "gate.evaluate", feature_id: job.data.featureId });
          throw err;
        }
      }),
    );
  });

  // Safety net for gates whose inputs change without a webhook (a long
  // running check, a self-hosted instance with no public URL).
  await ctx.boss.createQueue("gate.sweep");
  await ctx.boss.schedule("gate.sweep", "*/5 * * * *");
  await ctx.boss.work("gate.sweep", captureJobErrors(ctx.analytics, "gate.sweep", async () => {
    /**
     * Only cards whose gate can change with no event to say so: a
     * command to re-run, GitHub checks or review threads to re-read, a
     * judge to ask. A card gated on a person (manual) or on its own
     * run (run_succeeded, or no criteria at all) moves only when
     * something on this server moves it, and that path queues its own
     * evaluation; sweeping it was an evaluation per parked card every
     * five minutes, with GitHub calls behind the ones that had a pull
     * request, for nothing. The stage is read through the card's
     * current stage; a card with none is not gated on anything.
     */
    const gated = await ctx.db
      .select({ id: features.id })
      .from(features)
      .innerJoin(stages, eq(stages.id, features.currentStageId))
      .where(
        and(
          eq(features.status, "gated"),
          sql`exists (
            select 1 from jsonb_array_elements(${stages.gateCriteria}) as c
            where c ->> 'type' in ('command', 'checks_pass', 'pr_comments_resolved', 'agent_judge')
          )`,
        ),
      );
    for (const row of gated) {
      await ctx.boss.send("gate.evaluate", { featureId: row.id });
    }
    /**
     * Also here, not only at boot. A message parked because the team
     * was out of compute has no active run whose finish would deliver
     * it, and the allowance coming back is not an event anything
     * fires on. Five minutes of lag against a period boundary is
     * noise; a message that waits for the next deploy is a bug report.
     */
    await sweepStrandedMessages(ctx).catch((err: unknown) => {
      console.warn("the stranded message sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "gate.sweep" });
    });
    // Expired MCP grants are audit noise after a week. Revocation on the
    // run's terminal paths already ended them; this only reclaims rows.
    await sweepExpiredGrants(ctx).catch((err: unknown) => {
      console.warn("the expired MCP grant sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "gate.sweep" });
    });
    // Codes and authorization requests nobody finished, and client
    // registrations that never became a connection. /register takes no
    // session, so this is the only thing bounding that table.
    await sweepExpiredOAuth(ctx).catch((err: unknown) => {
      console.warn("the expired MCP OAuth sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "gate.sweep" });
    });
  }));

  /**
   * A PostHog gauge of runs waiting for a `run.execute` worker, every
   * five minutes. Skipped when analytics is off: the only consumer is
   * the dashboard that decides whether to add workers, and a queue
   * that backs up does so over hours, so minute resolution bought
   * nothing but a job, an archive row, and a query per minute.
   */
  if (ctx.analytics) {
    await ctx.boss.createQueue("run.queue-snapshot");
    await ctx.boss.schedule("run.queue-snapshot", "*/5 * * * *");
    await ctx.boss.work(
      "run.queue-snapshot",
      captureJobErrors(ctx.analytics, "run.queue-snapshot", async () => {
        await captureRunQueueDepth(ctx);
      }),
    );
  }

  await registerLinearJobs(ctx);
  await registerSlackJobs(ctx);
  await registerModelCatalogJobs(ctx);
}

/**
 * A sandbox command that fails carries its output on the error rather
 * than in its message, so `String(err)` reduces a page of installer
 * stderr to "ExecError: Command failed with exit code 1". The run
 * record is the only place a provisioning failure is reported to the
 * person who triggered it, so it gets the output too.
 *
 * Duck typed rather than an instanceof: the shape belongs to whichever
 * driver raised it, and the server does not import their SDKs.
 */
function describeSandboxError(err: unknown): string {
  // A plain Error carrying a written sentence is that sentence. The
  // "Error:" String() puts in front of it says nothing a reader wants,
  // while a driver's own subclass names who failed and is kept.
  // A missing driver is a plain sentence too. Its name says which
  // check failed; the run record should still show the sentence.
  const base =
    err instanceof SandboxDriverUnavailable || (err instanceof Error && err.name === "Error")
      ? err.message
      : String(err);
  if (typeof err !== "object" || err === null) return base;
  const { stderr, stdout } = err as { stderr?: unknown; stdout?: unknown };
  const output = [stderr, stdout].find((value) => typeof value === "string" && value.trim() !== "");
  if (typeof output !== "string") return base;
  // The tail, because an installer's useful line is its last one and a
  // run record is not the place for a megabyte of progress bars.
  // Without its last line when the message already quotes it, which
  // is how a script failure names that line without printing it twice.
  const lines = output.trim().split("\n").slice(-20);
  const last = lines.at(-1)?.trim();
  if (last && base.endsWith(last)) lines.pop();
  if (lines.length === 0) return base;
  return `${base}\n${lines.join("\n")}`;
}

function withDockerCursor(event: AgentEvent, cursor: number | undefined): AgentEvent {
  return cursor === undefined ? event : { ...event, sandboxCursor: cursor } as unknown as AgentEvent;
}
