import type { TurnState } from "@bento/core";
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
  BENTO_BROWSER_TOKEN_ENV,
  type BrowserAccess,
  type BuildCommandInput,
  type LiveAsk,
  type LiveSession,
  type LiveWire,
  type McpFile,
  type CustomProviderSelection,
} from "@bento/agents";
import { browserForRun } from "./browser-access.js";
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
  type Db,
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
import {
  applyToOpenPullRequests,
  captureRunPullRequestDescription,
  workspacePullRequestFile,
} from "./pull-request-description.js";
import { publishableRepositories } from "./publishable.js";
import { linkGitHubRemotes, refreshBaseBranches } from "./repo-remote.js";
import { branchForRun, cardBranch } from "./branch-rotation.js";
import { takeFollowUpBranch } from "./follow-up-branch.js";
import { recoverAncestryPublishFailures } from "./rebase-run.js";
import { runRepositorySetup } from "./repo-setup.js";
import { captureRunArtifacts, type CaptureArgs } from "./capture-artifacts.js";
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
import { buildResolverPrompt, buildSessionPrompt, buildStagePrompt, PUBLISHING_BY_COMMAND_REMINDER, PUBLISHING_REMINDER, repositoryInstructions } from "./prompt.js";
import { isSessionCard } from "./session-card.js";
import { COORDINATOR_CARRY_CHARS, COORDINATOR_SUMMARY_AT, DEFAULT_MAX_THREADS, coordinatorFollowUp, coordinatorOf, coordinatorSessionFill, sessionOf, coordinatorSessionStarted, summaryOwed, threadProfileId, isCoordinatorCard, listThreads, tellAllCoordinators, tellCoordinator, threadChanged } from "./project-chat.js";
import { finishMergedSessions } from "./project-pulls.js";
import { RUN_INPUTS_NOT_PLACED, placeRunInputs, withAttachedFiles, type RunInputFile } from "../message-attachments.js";
import { PROJECT_FILES_NOT_COPIED, placeProjectFiles, projectContext, projectContextPrompt } from "./project-context.js";
import { buildCoordinatorPrompt, coordinatorResumePreamble, PROJECT_TOOLS_AUTH_ENV, PROJECT_TOOLS_UNREACHABLE_NOTE, PROJECT_TOOLS_URL_ENV, threadTools } from "./project-chat-prompt.js";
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
import { prepareRunMcp, resolveGatewayBase, runGrantTtlMs } from "./mcp-run.js";
import { probeModelProxy, proxyModelCredentials } from "./model-proxy-env.js";
import { BENTO_SERVER_ID } from "../mcp/bento-tools.js";
import { SWARM_DESIGN_PATH } from "./swarm/design-document.js";
import { loadPlanSources, PLAN_SOURCE_DIR, writePlanSourceFiles, type PlanSource } from "./swarm/plan-sources.js";
import {
  extendRunGrant,
  mintRunGrant,
  revokeRunGrant,
  runGrantUses,
  runHadModelProxyFailure,
  sweepExpiredGrants,
} from "../mcp/grants.js";
import { sweepExpiredOAuth } from "../mcp/oauth-sweep.js";
import { pullRequestTemplateFor, shouldIncludeStageNotes, shouldShareAgentAuth } from "../settings.js";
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
import { appendRunEvent, saidEarlier } from "./transcript.js";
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
import { describeRunSubject, type PipelineSubject, type RunSubject } from "./run-subject.js";
import { enqueueSwarmTick, SWARM_TICK_QUEUE, tickAllLiveSwarms, tickSwarm } from "./swarm/coordinator.js";
import { SWARM_LAND_QUEUE, resumeClaimedLandings } from "./swarm/landing.js";
import { SWARM_PUSH_QUEUE, ensureSwarmPushWorker, remoteBranchBundles } from "./swarm/remote-branches.js";
import { reapIdleCardSandboxes } from "./idle-card-sandbox.js";
import { archiveIdleSessions } from "./session-auto-archive.js";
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
 * Executes one agent run end to end. Invoked by the run.execute worker; safe
 * to retry because terminal states are written once.
 */
export async function executeRun(ctx: AppContext, runId: string): Promise<void> {
  const [found] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  if (!found) throw new Error(`run ${runId} not found`);
  if (found.status !== "queued") return; // already picked up
  /**
   * Everything that differs between a card's run and a swarm's is read off
   * the subject.
   */
  const subject = await describeRunSubject(ctx, found);
  const { run, profile, project, repoRows } = subject;
  const emitBoard = (status: string) => subject.emitBoard(status);
  /**
   * No checkout: cancelled, not failed and not thrown. A throw left the row
   * queued to retry forever, and a failure reads as the agent having run.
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
    // Not billed: the agent never started.
    await announceRunFinished(ctx, runId, "cancelled", false);
    // Settlement tells the card or the tree this run is over.
    await subject.settle(ctx);
    return;
  }

  /**
   * Claimed by compare-and-set: boot recovery re-queues every waiting run, so
   * two workers can pick up the same one.
   */
  // The database computes the queue wait from its own clock. The claim also
  // names this process as the run's owner (run-ownership.ts).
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

  // A live sandbox keeps the driver that created it; otherwise the project's
  // provider decides.
  let driver: SandboxDriver;
  let chosenDrivers: ProvisionDrivers;
  try {
    chosenDrivers = await driversForRun(ctx.db, ctx, subject, run.startedBy);
    driver = chosenDrivers.driver;
  } catch (err) {
    console.error(`sandbox provisioning failed for run ${runId}:`, err);
    // Choosing a driver reads only this deployment's configuration, so its
    // failure is Bento's.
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
  // Resolved before provisioning: the sandbox mounts logins, and a mounted
  // login counts as a credential below. Keychain logins travel as env vars.
  // Never for an ollama/ model, whose server would receive the shared login.
  // Hosted credentials never come from the server's environment (see
  // resolveAgentEnv).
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
  // A custom provider key is sufficient; forwarding other keys would hand the
  // sandbox credentials it does not need.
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
   * With an env token the config mounts are dropped: they are read-only, and
   * Claude Code's Bash tool writes session state under ~/.claude (EROFS).
   */
  const authMounts = !sharesLogin || Object.keys(authEnv).length > 0 ? [] : await agentAuthMounts(ctx, adapter);
  /**
   * Whether this run spends a subscription rather than a key, recorded now
   * because the setting can change mid-run. It is what was actually handed
   * over, not what the setting says.
   */
  const sharedAgentAuth = Boolean(personalAccount) || authMounts.length > 0 || Object.keys(authEnv).length > 0;
  if (sharedAgentAuth) {
    await ctx.db.update(agentRuns).set({ sharedAgentAuth: true }).where(eq(agentRuns.id, runId));
  }

  /**
   * The transcript starts before the sandbox: provisioning can take minutes,
   * and the driver reports each step through saySystem.
   */
  const sayAsUser = (text: string) =>
    appendRunEvent(ctx, runId, { type: "message", role: "user", text });
  /**
   * `step` marks a routine boot line, which consoles fold into one changing
   * line (`foldProgress`).
   */
  const saySystem = (text: string, options?: { step?: boolean }) =>
    appendRunEvent(ctx, runId, { type: "message", role: "system", text, ...(options?.step ? { progress: true } : {}) });
  // Only a prompt the user typed opens the transcript; generated prompts stay
  // out.
  if (run.prompt && run.role === "stage") await sayAsUser(run.shownPrompt ?? run.prompt);
  if (run.role === "rebase") {
    await saySystem(
      "Resolving merge conflicts: the agent rebases the branch onto the latest base branch, and the server force pushes it with lease protection when the run finishes.",
    );
  }

  const customProviderError = customProvider && customProviderRunError(customProvider, profile.cli);
  if (customProviderError) {
    await finishRun(ctx, runId, { ok: false, error: customProviderError }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }

  const disk = await ctx.diskSpace?.check().catch(() => null);
  if (disk?.warning) await saySystem(disk.warning);

  let handle: SandboxHandle;
  let executionSandbox: { id: string; generation: number } | undefined;
  let prepared: PreparedRepository[] = [];
  /** Timed around provisionWorkspace alone, for the sandbox metric. */
  let provisionMs = 0;
  let readyPhases: SandboxReadyPhases = {};
  let sandboxOrigin: SandboxOrigin = "new";
  const publisher = await githubConnectionFor(ctx, subject.organizationId);
  // Work a run cut off by a crash or a cancel left on the follow-up branch.
  await settleFollowUpBranch(ctx, { driver, runId, subject, repoRows });
  /**
   * A card whose pull request merged runs on the current base. Work runs
   * only: a judge or rebase is not new work, and a swarm's branches belong
   * to the merge queue.
   */
  const rotation =
    subject.kind === "pipeline" && subject.run.role === "stage"
      ? await branchForRun(ctx.db, publisher, {
          featureId: subject.feature.id,
          branch: cardBranch(subject.feature),
          followUpBranch: subject.feature.followUpBranch,
        })
      : { branch: subject.branch, replaced: [] as Awaited<ReturnType<typeof branchForRun>>["replaced"] };
  const { branch, replaced } = rotation;
  if (subject.kind === "pipeline" && replaced.length > 0) subject.feature = { ...subject.feature, followUpBranch: branch };
  // The follow-up branch starts at origin/<base>. Host drivers share a
  // checkout, so fetch it first.
  if (replaced.length > 0 && driver.workspace === "host") {
    await refreshBaseBranches(repoRows.map((r) => ({ localPath: r.localPath, defaultBranch: r.defaultBranch })));
  }
  const restrictNetwork = await organizationRestrictsNetwork(ctx, subject.organizationId);
  try {
    // The allowlist is built whenever Modal may make this machine, including
    // as the fallback behind a sprite.
    const modalNetwork =
      restrictNetwork && allCandidates(chosenDrivers).some((d) => d.provider === "modal")
        ? await modalNetworkForProject(ctx, project.id, subject.organizationId, profile.cli, profile.model, run.startedBy, run.personalCredentialIds)
        : {};
    // Both boards provision through provisionWorkspace.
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
       * Install only the CLI this run spawns. Safe because every run
       * provisions for its own agent first.
       */
      agentBinaries: toolchainBinaries([profile.cli]),
      /**
       * Modal's image is built once per set of CLIs, so the wider set costs
       * nothing and covers a locked network that cannot install later. A
       * swarm asks for all agents. Computed only when Modal may make the
       * machine.
       */
      ...(allCandidates(chosenDrivers).some((candidate) => candidate.provider === "modal")
        ? {
            imageAgentBinaries:
              subject.kind === "pipeline"
                ? await pipelineAgentBinaries(ctx.db, { pipelineId: subject.feature.pipelineId, runCli: profile.cli })
                : AGENT_BINARIES,
          }
        : {}),
      /** A leaf's branch starts from the swarm's branch, where earlier leaves landed. */
      ...(subject.kind === "swarm" && subject.task && subject.swarm.branchName
        ? { startFromBranch: subject.swarm.branchName }
        : {}),
      /**
       * The swarm's own branch starts from the branch a person named. A
       * missing branch is git's refusal here, not a silent start from the
       * default branch.
       */
      ...(subject.kind === "swarm" && !subject.task && subject.swarm.startBranch
        ? { startFromBranch: subject.swarm.startBranch }
        : {}),
      ...(subject.kind === "swarm" ? { workerIsolation: subject.workerIsolation } : {}),
      /**
       * On a clone driver the swarm's unpushed branch is read out of the
       * swarm's own machine.
       */
      ...(subject.kind === "swarm" && subject.task && subject.swarm.branchName && driver.workspace === "clone"
        ? { startFromBundles: await swarmBranchBundles(ctx, subject.swarm, repoRows) }
        : {}),
      /**
       * A swarm machine made again after it was lost starts on the branch
       * GitHub holds.
       */
      ...(subject.kind === "swarm" && !subject.task && driver.workspace === "clone"
        ? await swarmRestoreBundles(ctx, subject.swarm, repoRows)
        : {}),
      /** A card whose machine is gone is made again on the branch Bento pushed for it. */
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
    // The driver that made the machine, which on "auto" may be the fallback.
    // Everything from here goes through it.
    driver = workspace.driver;
    if (subject.kind === "swarm" && workspace.sandboxRow) {
      await recordSwarmWorkspace(ctx, subject, workspace.sandboxRow.id, branch);
    }

    // Link the run to its sandbox so rollback can find it. The provider goes
    // on the run too, because the sandbox row is rewritten when the machine
    // is made again.
    await ctx.db
      .update(agentRuns)
      .set({
        sandboxProvider: workspace.handle.provider,
        ...(workspace.sandboxRow ? { sandboxId: workspace.sandboxRow.id } : {}),
      })
      .where(eq(agentRuns.id, runId));
  } catch (err) {
    /*
     * The swarm's branch is gone with tasks landed on it. Its own message,
     * which the coordinator's restart rules read, and its own source in error
     * tracking.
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
     * The log and error tracking get every attempt. The run record gets what
     * the person can act on, behind the "sandbox provisioning failed:" prefix
     * the coordinator's restart rules read. Billing comes from the error
     * (provisionFault), not these words.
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
   * Proxied provider keys are swapped for the run's grant token once the
   * driver is known (it decides the proxy's address). Minted before MCP,
   * which joins this grant. A grant that cannot be minted ends the run as
   * Bento's failure.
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

  // A coordinator's thread commands authenticate with the run's grant, which
  // a run with no proxied key and no MCP server would otherwise never mint.
  const coordinatorRun = subject.kind === "pipeline" && isCoordinatorCard(subject.feature);
  // A session opens and updates its own pull request with the same grant.
  const threadRun = subject.kind === "pipeline" && !coordinatorRun && run.role === "stage" && isSessionCard(subject.feature);
  const browserWanted = subject.kind === "pipeline" && run.role === "stage" ? subject.feature.browser : null;
  let toolsBase = coordinatorRun || threadRun || browserWanted === "bento" ? resolveGatewayBase(ctx, driver) : null;
  // A local server binds loopback, which not every Docker forwards to. The
  // proxy's readiness route is this server at the same address.
  if (toolsBase && ctx.env.BENTO_MODE === "local" && driver.provider !== "local-process") {
    const probe = await probeModelProxy(driver, handle, toolsBase);
    if (!probe.ok) {
      console.warn(`run ${runId}: the sandbox could not reach the project's thread commands (${probe.detail})`);
      if (coordinatorRun) await saySystem(PROJECT_TOOLS_UNREACHABLE_NOTE);
      toolsBase = null;
    }
  }
  if (toolsBase && !grantToken) {
    try {
      grantToken = await mintRunGrant(ctx, {
        runId,
        organizationId: subject.organizationId,
        actingUserId: run.startedBy,
        serverIds: [],
        ttlMs: runGrantTtlMs(ctx),
      });
    } catch (err) {
      console.error(`could not mint the project tools grant for run ${runId}:`, err);
    }
  }
  const projectToolsEnv: Record<string, string> =
    (coordinatorRun || threadRun) && toolsBase && grantToken
      ? { [PROJECT_TOOLS_URL_ENV]: `${toolsBase}/api/project-tools`, [PROJECT_TOOLS_AUTH_ENV]: `Bearer ${grantToken}` }
      : {};

  // MCP servers are attached before the command is built, so the gateway
  // flags join the argv. Never fails the run.
  const { extraArgs: mcpArgs, cardTools, env: mcpEnv } = await prepareRunMcp(ctx, {
    runId,
    organizationId: subject.organizationId,
    actingUserId: run.startedBy,
    driver,
    adapter,
    handle,
    restrictNetwork,
    mountedConfigPaths: authMounts.map((m) => m.containerPath),
    // Bento's own tools, the same list for both boards so one rule handles a
    // name clash with a team server.
    ownServers: [
      ...subject.ownMcpServers,
      ...(subject.kind === "pipeline" ? [{ id: BENTO_SERVER_ID, slug: BENTO_SERVER_ID }] : []),
    ],
    ...(subject.kind === "swarm" ? { swarmId: subject.swarm.id } : {}),
    grantToken,
    say: async (text) => {
      if (!(await saidEarlier(ctx, runId, run, text))) await saySystem(text);
    },
  });

  // Adapter variables go first, so anything the organization saved under the
  // same name wins. A shared login counts as a credential.
  if (!customProvider && !personalAccount && missing.length > 0 && authMounts.length === 0 && Object.keys(authEnv).length === 0) {
    // The message has to name a fix that exists in this mode and for this
    // tool.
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

  // On the local process driver nothing installs the CLI, so a missing one
  // ends the run here with how to install it.
  const absentTool = await missingAgentTool(ctx, driver, profile.cli);
  if (absentTool) {
    await finishRun(ctx, runId, { ok: false, error: missingToolMessage(driver.provider, absentTool, profile.cli) }, null);
    emitBoard("failed");
    await subject.settle(ctx);
    return;
  }
  // Snapshot before the agent touches anything, so the run can be undone.
  // Drivers without snapshots rely on git.
  if (driver.snapshot) {
    const snapshotStarted = performance.now();
    try {
      const checkpointId = await driver.snapshot(handle, subject.snapshotLabel);
      await ctx.db.update(agentRuns).set({ checkpointId }).where(eq(agentRuns.id, runId));
    } catch (err) {
      // A missing snapshot costs rollback, not the run.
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

  /** The repositories' setup commands, once per sandbox. */
  /* Skipped for a swarm whose deliverable is a document: nothing is built. */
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

  const browsing: Awaited<ReturnType<typeof browserForRun>> =
    browserWanted
      ? await browserForRun({
          wanted: browserWanted,
          panelUrl: toolsBase && grantToken ? `${toolsBase}/api/browser-tools/mcp` : null,
          provider: driver.provider,
          cli: profile.cli,
          env: { ...adapter.env?.({ prompt: "", model: profile.model, cwd: "", credentials: runEnv }), ...runEnv, ...customProvider?.env },
          loginEnv: authEnv,
        })
      : { loginEnv: authEnv };
  if (browsing.refused && !(await saidEarlier(ctx, runId, run, browsing.refused))) await saySystem(browsing.refused);

  const { argv, live, liveChannel, wire, workdir, toolEnv, files, threadToolsVersion } = await buildRunCommand(ctx, {
    driver,
    subject,
    adapter,
    prepared,
    handle,
    sendInitialPrompt: true,
    mcpArgs,
    cardTools,
    projectTools: Object.keys(projectToolsEnv).length > 0,
    setupWarning: setupFailure,
    credentials: runEnv,
    ...(browsing.browser ? { browser: browsing.browser } : {}),
    ...(customProvider?.selection ? { customProvider: customProvider.selection } : {}),
  });

  const execEnv = {
    ...mergeAgentExecEnv(toolEnv, runEnv, browsing.loginEnv, await gitIdentityEnv(ctx)),
    ...withToolConfig(customProvider?.env ?? {}, toolEnv),
    ...mcpEnv,
    ...projectToolsEnv,
    ...(browsing.browser?.via === "bento" && grantToken ? { [BENTO_BROWSER_TOKEN_ENV]: grantToken } : {}),
  };

  // Tool settings files, written before every run because the sandbox
  // outlives it.
  for (const file of files) {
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
   * Messages the agent wrote while no server was attached are read back from
   * the CLI's session record before the resumed process starts.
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
   * A planner run resumes a session file in the swarm's machine. A machine
   * made again does not have it, so check first and go in fresh.
   */
  if (run.cliSessionId && subject.kind === "swarm" && run.role === "planner") {
    const there = await plannerSessionStillThere({ driver, handle, adapter, sessionId: run.cliSessionId, cwd: workdir });
    if (!there) {
      await ctx.db.update(agentRuns).set({ cliSessionId: null }).where(eq(agentRuns.id, runId));
      run.cliSessionId = null;
    }
  }

  /** One task, one agent: stop an agent a restart left running in a reused machine. */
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
   * Every run on a live adapter gets a conversation, because closing stdin is
   * what ends the process.
   */
  if (live && liveChannel && wire) {
    const conversation = withTurnCapture(
      await liveConversationFor(ctx, subject, driver, Object.keys(projectToolsEnv).length > 0),
      runId,
      async () => {
        await settleFollowUpBranch(ctx, { driver, handle, runId, subject, repoRows });
        await captureRunArtifacts(ctx, artifactCapture(ctx, runId, subject, driver, handle, repoRows));
      },
    );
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
      onTurnState: (state) => announceTurn(ctx, runId, state),
    });
    // The message routes and the swarm coordinator deliver through this
    // handle.
    if (conversation) {
      ctx.liveInputs.set(runId, {
        delivery: live.delivery,
        deliver: liveHold.deliver,
        // Only a card's stage run can be interrupted.
        ...(interruptible(subject) ? { interrupt: interruptOrStop(ctx, runId, liveHold) } : {}),
        waiting: liveHold.waiting,
        close: liveHold.dispose,
        // How another server's message route reaches this session: the row is
        // committed there and claimed here.
        pump: liveHold.pump,
      });
    }
    liveSession = liveHold;
  }
  // If another server adopts this run, the hold timer must not close stdin
  // under it (see disownRun).
  ownershipOf(ctx).onDisown.set(runId, () => liveSession?.detach());

  /**
   * After each turn, parked messages are fed in, oldest first. A manual
   * stage, a session, or a planner with workers going may hold the process
   * open; everything else closes stdin.
   */
  const onTurnFinished = async (ok: boolean, interrupted = false) => {
    if (!liveSession) return;
    await liveSession.onTurnFinished(ok, interrupted);
  };
  // "Starting agent." at spawn and "Agent started." on the first event
  // separate a long model turn from a CLI that never came up.
  await saySystem("Starting agent.", { step: true });
  /**
   * The end of the wait the sandbox metric measures: the first event of a
   * streamed CLI, the spawn of a text-mode one.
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
  // See settleAgentResult.
  let lastTurnInterrupted = false;
  /**
   * "running" is the last write before the exec, so a restart after it can
   * reattach. Compare and set: a handler that hung can return after
   * reapStalledRuns closed its run.
   */
  const [stillOurs] = await ctx.db
    .update(agentRuns)
    // live_session is recorded for a reattach (see liveSessionFor).
    .set({ status: "running", agentStartedAt: new Date(), liveSession: live !== null, threadTools: threadToolsVersion > 0, threadToolsVersion })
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
      // Deltas go to the bus only; the transcript gets the finished message.
      onDelta: (delta) => ctx.bus.emitRunDelta(runId, delta),
      ...(wire && liveChannel ? { readLine: (line: string) => readLiveLine(ctx, runId, wire, liveChannel, line, () => liveSession) } : {}),
      onEvent: recordingRun(async (event, cursor) => {
        // A draining or disowned process only consumes.
        if (yielded(ctx, runId)) return;
        if (!agentReported) {
          agentReported = true;
          if (announcesLaunchOnFirstEvent(adapter)) {
            reportAgentUp();
            await saySystem("Agent started.", { step: true });
          }
        }
        /**
         * Record the session id as soon as the CLI announces it, so a run
         * that dies early can still be resumed.
         */
        if (!sessionRecorded && event.type === "init" && event.sessionId) {
          sessionRecorded = true;
          await ctx.db.update(agentRuns).set({ cliSessionId: event.sessionId }).where(eq(agentRuns.id, runId));
        }
        await appendRunEvent(ctx, runId, withDockerCursor(withTrustedCost(profile.cli, profile.model, event), cursor));
        if (event.type === "result") {
          lastTurnInterrupted = event.interrupted === true;
          // A completed turn confirms every message this run was carrying.
          await confirmDelivered(ctx.db, runId);
          if (subject.kind === "swarm") await confirmSwarmMessagesDelivered(ctx.db, runId);
          await onTurnFinished(event.ok, event.interrupted === true);
        }
        // The board shows the agent's last spoken line.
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
    // A draining or disowned process does not end runs.
    if (yielded(ctx, runId)) return;
    // A cancelled run is not a failure.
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

interface RunSettlement {
  driver: SandboxDriver;
  runId: string;
  subject: RunSubject;
  repoRows: (typeof repositories.$inferSelect)[];
  prepared: PreparedRepository[];
  handle: SandboxHandle;
  branch: string;
  publisher: Awaited<ReturnType<typeof githubConnectionFor>>;
  argv: string[];
  result: { outcome: RunOutcome; exitCode: number; events: readonly unknown[]; neverStarted?: "refused" | "gone" | undefined };
  emitBoard: (status: string) => void;
  endedInterrupted: boolean;
}

/**
 * pool relays the endpoint's status and message, which never say where in
 * Bento the fix is.
 */
/** Points at the screen that holds the missing key. */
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

/** Text-mode adapters emit their only event at exit, so they skip "Agent started.". */
export function announcesLaunchOnFirstEvent(adapter: { stdoutMode?: string }): boolean {
  return adapter.stdoutMode !== "text";
}

/**
 * Auth and model matches require dsh's own `dsh:` prefix, so a tool's output
 * mentioning 401 is not blamed on the saved key.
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
 * Per-tool next steps for a failure the CLI already named, used by the hosted
 * settle path and runner-reported errors.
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
 * Runner-executed failures skip settleAgentResult, so tool-specific advice is
 * added here.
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

/** A custom provider brings opencode's whole config in one variable, so what the adapter put there is merged in. */
export function withToolConfig(providerEnv: Record<string, string>, toolEnv: Record<string, string>): Record<string, string> {
  const name = "OPENCODE_CONFIG_CONTENT";
  if (!providerEnv[name] || !toolEnv[name]) return providerEnv;
  return { ...providerEnv, [name]: JSON.stringify({ ...JSON.parse(toolEnv[name]), ...JSON.parse(providerEnv[name]) }) };
}

export function mergeAgentExecEnv(
  toolEnv: Record<string, string>,
  agentEnv: Record<string, string>,
  authEnv: Record<string, string>,
  identityEnv: Record<string, string>,
): Record<string, string> {
  return { ...toolEnv, ...agentEnv, ...authEnv, ...identityEnv };
}

export const STOPPED_AFTER_INTERRUPT_MESSAGE = "Session paused. Your next message will resume it.";

function interruptible(subject: RunSubject): boolean {
  return subject.kind === "pipeline" && subject.run.role === "stage";
}

/**
 * Stop on a live run interrupts the turn. A turn the protocol cannot name (it
 * started before this process attached) stops the run instead, keeping its
 * session.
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
 * Everything after the agent process ends: naming the failure, publishing
 * branches, writing the terminal state. Shared by executeRun and
 * resumeInterruptedRun.
 */
async function settleAgentResult(ctx: AppContext, settlement: RunSettlement): Promise<void> {
  const { driver, runId, subject, repoRows, prepared, handle, branch, publisher, argv, result, emitBoard } = settlement;
  await settleTurnCaptures(runId);
  await settleFollowUpBranch(ctx, { driver, handle, runId, subject, repoRows });
  const { profile } = subject;
  const runRole = subject.run.role;
  const saySystem = (text: string) =>
    appendRunEvent(ctx, runId, { type: "message", role: "system", text });
  const { exitCode } = result;
  /**
   * An interrupted run that ended cleanly with nobody writing is stopped, not
   * failed. Cost, artifacts and branch are still settled; the card neither
   * fails nor advances.
   */
  const stopped = settlement.endedInterrupted && exitCode === 0 && subject.kind === "pipeline";
  // Claude Code prices an Ollama model as a Claude one. See trustedCostUsd.
  const { costUsd: reportedCost, ...reportedOutcome } = result.outcome;
  const cost = trustedCostUsd(profile.cli, profile.model, reportedCost);
  const outcome: RunOutcome = cost === undefined ? reportedOutcome : { ...reportedOutcome, costUsd: cost };
  if (!outcome.ok && !stopped) {
    /**
     * A resume against a session the sandbox no longer holds fails instantly
     * and echoes the dead id back. Wipe it and start a fresh run with the
     * same prompt; the retry carries no session id, so it cannot loop.
     */
    const [reread] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
    // The automatic retry is the card's; a swarm's failed run is the
    // coordinator's to decide about.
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
        // Busy means finishRun's queued-message delivery already started the
        // continuation.
        const next = await startRunIfIdle(ctx.db, {
          type: "pipeline" as const,
          featureId: feature.id,
          stageId: runRow.stageId,
          agentProfileId: runRow.agentProfileId,
          prompt: runRow.prompt,
          shownPrompt: runRow.shownPrompt,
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
     * A sandbox that never ran the agent is the sandbox's failure. The driver
     * says so on the exit itself (neverStarted), so nothing the agent printed
     * can claim it. The run record gets one sentence the coordinator's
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
      // A machine that refused the start is still there for the next try; one
      // that is gone is not.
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
    // The error's tail is the agent's own output, so the provider must also
    // say the machine is down. A failed lookup confirms nothing.
    if ((outcome.error ?? "").includes(SANDBOX_STOPPED_MESSAGE) && (await sandboxConfirmedDown(driver, handle))) {
      console.error(`the sandbox of run ${runId} stopped under its agent:`, outcome.error);
      await finishRun(ctx, runId, { ...outcome, error: SANDBOX_STOPPED_RUN_ERROR, fault: "sandbox" }, exitCode);
      emitBoard("failed");
      await subject.settle(ctx);
      return;
    }
    /**
     * The run limit stops the CLI mid-turn; the drivers name the stop in the
     * error's tail (execTimeoutMessage).
     */
    const timedOut = isExecTimeout(outcome.error ?? "");
    // A revoked login has one fix, so the failure names it.
    const authDead = /401|revoked|authentication_error|OAuth token/i.test(outcome.error ?? "");
    /**
     * A CLI missing from the sandbox fails at spawn; provisioning retries the
     * install on the next run. Only for a process that produced no event, and
     * waived only on exit 127: the phrase is text, and text does not decide a
     * bill.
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
              // Provisioning installs the CLI, so a sandbox without it is the
              // sandbox's failure.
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

  // Artifacts are captured while the sandbox is still there, and before the
  // gate evaluates.
  await captureRunArtifacts(ctx, artifactCapture(ctx, runId, subject, settlement.driver, handle, repoRows));

  /** Only a card publishes. A swarm's work reaches its branch through the merge queue. */
  if (subject.kind === "pipeline") {
    const { feature, stage } = subject;
    // The server pushes only when the stage asks for a pull request, and
    // before the gate so checks_pass has one to read. A rebase run always
    // publishes. A backlog session publishes only when its person or its agent asks.
    const mustPublish = runRole === "rebase" || (stage.createPr && !isSessionCard(feature));
    const describedPullRequest =
      runRole === "stage" &&
      (await captureRunPullRequestDescription(ctx, { driver: settlement.driver, handle, feature, runId }));
    // A publish below applies it to what it opens; otherwise only a pull request already open takes it now.
    if (describedPullRequest && !mustPublish) await applyToOpenPullRequests(ctx, feature, saySystem);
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
      const template = await pullRequestTemplateFor(ctx, feature.organizationId);
      const publishables = publishableRepositories({ repoRows, prepared, handle, driver: settlement.driver });
      const { published, failures, notesOnly } = await publishFeatureBranches(ctx.db, publisher, {
        featureId: feature.id,
        featureTitle: feature.title,
        branch,
        repositories: publishables,
        template,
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
          template,
        },
        runRow?.startedBy ?? "system",
      );
      // After the push, so a description set during the run lands on the pull
      // request it created.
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
    for (const note of publishNotes) await saySystem(note);
  }

  // Persist publication notes before announcing the terminal state, or an SSE
  // client closes on run_done and misses them.
  if (stopped) {
    await saySystem(STOPPED_AFTER_INTERRUPT_MESSAGE);
    await finishRun(ctx, runId, outcome, exitCode, { stopped: true });
    emitBoard("cancelled");
    // Not settled: the gate would read a finished run as the stage's work
    // being done.
    return;
  }
  await finishRun(ctx, runId, outcome, exitCode);
  emitBoard("succeeded");

  // A finished run triggers the card's gate or the swarm's reconciler.
  await subject.settle(ctx);
}

function runLimitReason(ctx: AppContext): string {
  return `The agent hit the ${ctx.env.BENTO_RUN_TIMEOUT_MIN} minute run limit and was stopped. Send it a message to continue where it left off.`;
}

/** Anything but the two common exec failures keeps the raw error. */
/**
 * A failure thrown by the sandbox driver's stream, tagged so the catch can
 * tell it from a failure in recording an event.
 */
class SandboxExecError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = cause instanceof Error ? cause.name : "Error";
  }
}

/**
 * A failure in this server's handling of an agent event, so the catch can
 * name it Bento's.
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
 * Reports a rejection out of runAgent to error tracking, labelled by what
 * threw. A run limit is not reported: that stop was ours.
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
 * SandboxExecError is the sandbox's fault and RunRecordingError is Bento's.
 * Anything else is billed.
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
 * Builds the agent's command line and, for live adapters, the stdin channel.
 * The opening prompt is written only on a first run: a resumed process
 * already consumed it.
 */
/** A live hold ends a minute short of the run limit, leaving the CLI room to exit. */
const HOLD_MARGIN_MS = 60_000;

/** An agent's tools are fixed when it starts, so one whose browser setting changed hears nothing more. */
function endedByBrowserChange(ctx: AppContext, feature: Pick<typeof features.$inferSelect, "id" | "browser">, conversation: LiveConversation): LiveConversation {
  return {
    ...conversation,
    goesOn: async () => {
      const [now] = await ctx.db.select({ browser: features.browser }).from(features).where(eq(features.id, feature.id)).limit(1);
      return !now || now.browser === feature.browser;
    },
  };
}

/** Who a run on a live adapter is talking to, or null for a run nobody can message. */
async function liveConversationFor(
  ctx: AppContext,
  subject: RunSubject,
  driver: Pick<SandboxDriver, "provider">,
  /** Whether this run can call the project tools, so a summary can be asked for. */
  projectTools = true,
): Promise<LiveConversation | null> {
  if (subject.kind === "pipeline") {
    const conversation = endedByBrowserChange(ctx, subject.feature, cardConversation(ctx, {
      featureId: subject.feature.id,
      runId: subject.run.id,
      role: subject.run.role,
      gateType: subject.stage.gateType,
      session: isSessionCard(subject.feature),
      idleSec: liveIdleSeconds({ configured: ctx.env.BENTO_LIVE_IDLE_SEC, provider: driver.provider }),
    }));
    const featureId = subject.feature.id;
    // A held thread's run does not end with its turn, so the turn's end and a
    // question are what its coordinator hears.
    if (subject.feature.coordinatorId) {
      const record = conversation.questions?.record;
      return {
        ...conversation,
        onWaiting: () => threadChanged(ctx, featureId),
        ...(conversation.questions && record
          ? {
              questions: {
                ...conversation.questions,
                record: async (ask) => {
                  const id = await record(ask);
                  if (id) void threadChanged(ctx, featureId);
                  return id;
                },
              },
            }
          : {}),
      };
    }
    // Reports that arrived during the coordinator's turn and woke nothing.
    if (isCoordinatorCard(subject.feature)) {
      return {
        ...conversation,
        // Only a new run can ask for the summary or open the fresh session, so a
        // session is let go once it owes a summary it can be asked for, or is full.
        holdFor: async (ok) => {
          const fill = await coordinatorSessionFill(ctx.db, featureId, ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS).catch(() => 0);
          if (fill >= 1) return 0;
          if (fill >= COORDINATOR_SUMMARY_AT && projectTools) {
            const session = await sessionOf(ctx.db, featureId).catch(() => null);
            if (session && summaryOwed(session)) return 0;
          }
          return conversation.holdFor(ok);
        },
        onWaiting: async () => {
          const session = await sessionOf(ctx.db, featureId).catch(() => null);
          if (session) await tellCoordinator(ctx, session.id).catch(() => {});
        },
      };
    }
    return conversation;
  }
  return swarmLiveConversation(ctx, subject, driver.provider);
}

/**
 * Where a run's artifacts go and how the transcript announces them, for the
 * capture at the run's end and after each live turn.
 */
function artifactCapture(
  ctx: AppContext,
  runId: string,
  subject: RunSubject,
  driver: SandboxDriver,
  handle: SandboxHandle,
  repoRows: { name: string }[],
): CaptureArgs {
  return {
    driver,
    runId,
    organizationId: subject.organizationId,
    ...(subject.kind === "pipeline"
      ? {
          owner: { featureId: subject.feature.id },
          // A session's files belong to the session, not the stage its runs
          // name.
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
    say: (text) => appendRunEvent(ctx, runId, { type: "message", role: "system", text }),
    sayKept: (text, artifacts) => appendRunEvent(ctx, runId, { type: "message", role: "system", text, artifacts }),
  };
}

/** Moves the card onto its follow-up branch if this run changed something there, and says so. */
async function settleFollowUpBranch(
  ctx: AppContext,
  run: {
    driver: SandboxDriver;
    handle?: SandboxHandle;
    runId: string;
    subject: RunSubject;
    repoRows: { name: string; defaultBranch: string }[];
  },
): Promise<void> {
  const { subject } = run;
  if (subject.kind !== "pipeline") return;
  if (!subject.feature.followUpBranch) return;
  const { driver, handle, repoRows } = run;
  try {
    const taken = await takeFollowUpBranch(ctx, ctx.db, { featureId: subject.feature.id, driver, handle, repositories: repoRows });
    // Read back, because the agent's own open_pull_request may have moved the card already.
    const [now] = await ctx.db
      .select({ branchName: features.branchName, followUpBranch: features.followUpBranch, prNumber: features.prNumber })
      .from(features)
      .where(eq(features.id, subject.feature.id));
    if (now) subject.feature = { ...subject.feature, ...now };
    if (taken) await appendRunEvent(ctx, run.runId, { type: "message", role: "system", text: taken.note });
  } catch (err) {
    // The branch still waits, so the next turn or run asks again.
    console.warn(`could not move card ${subject.feature.id} onto its follow-up branch:`, err);
    ctx.analytics?.captureException(err, null, null, { run_id: run.runId, source: "follow_up_branch" });
  }
}

/** The capture each finished turn started, so the run's own capture waits for it. */
const turnCaptures = new Map<string, Promise<void>>();

async function settleTurnCaptures(runId: string): Promise<void> {
  await turnCaptures.get(runId);
  turnCaptures.delete(runId);
}

/**
 * Captures what a turn left in the artifacts directory as the session waits,
 * so a held conversation shows its images then, not when the run ends.
 */
function withTurnCapture(conversation: LiveConversation | null, runId: string, capture: () => Promise<void>): LiveConversation | null {
  if (!conversation) return conversation;
  return {
    ...conversation,
    onWaiting: async () => {
      await conversation.onWaiting?.();
      const next = (turnCaptures.get(runId) ?? Promise.resolve()).then(capture);
      turnCaptures.set(runId, next);
    },
  };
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
    mcpArgs?: string[];
    /** Absent on reattach, where the live process already carries its environment. */
    credentials?: Record<string, string>;
    customProvider?: CustomProviderSelection;
    browser?: BrowserAccess;
    /** The prompt mentions splitting a card only when the tool for it is there. */
    cardTools?: boolean;
    /** Whether a coordinator's thread commands reach this server. */
    projectTools?: boolean;
  },
): Promise<{
  argv: string[];
  live: LiveSession | null;
  liveChannel: LineChannel | null;
  wire: LiveWire | null;
  workdir: string;
  toolEnv: Record<string, string>;
  files: McpFile[];
  /** The agent was handed a thread's project commands, now or earlier in its session. */
  threadToolsVersion: number;
}> {
  const { driver, subject, adapter, prepared, handle } = input;
  const { run, profile, repoRows } = subject;
  // A container mounts the workspace at /workspace; the local driver uses the
  // host path.
  const mounted = prepared.map((repo) => {
    const row = repoRows.find((r) => r.name === repo.name);
    return {
      name: repo.name,
      mountPath: repositoryPathIn(handle.workdir, repo.name),
      testCommand: resolveRepositoryCommands(row ?? {}).testCommand,
    };
  });
  // With several repositories the agent starts at the workspace root.
  const workdir = mounted.length === 1 ? mounted[0]!.mountPath : handle.workdir;

  /** The role's prompt, built from the subject. */
  /*
   * A swarm's plan sources are copied into the workspace before the prompt is
   * built, so it can name their paths. Not for the resolver, whose prompt
   * never mentions the plan.
   */
  const planSources =
    subject.kind === "swarm" && subject.run.role !== "resolver" ? await planSourcesInWorkspace(ctx, driver, handle, subject.swarm.id) : [];
  const coordinator = subject.kind === "pipeline" && isCoordinatorCard(subject.feature);
  // A reattach has no say here: its process already holds the commands.
  const projectTools = input.projectTools ?? resolveGatewayBase(ctx, driver) !== null;
  const rolePrompt = coordinator
    ? await coordinatorPrompt(ctx, subject, mounted, projectTools, Boolean(run.prompt) && !run.cliSessionId)
    : await buildSubjectPrompt(ctx, subject, mounted, handle, input.cardTools ?? false, planSources, input.projectTools === true);
  const resume = Boolean(run.cliSessionId) && !forgetsBetweenRuns(profile.cli);
  // Judge and rebase prompts ignore a compacted history.
  const compacted =
    subject.kind === "pipeline" && run.prompt && run.role === "stage" && !resume
      ? await compactedConversation(ctx.db, subject.feature.id, run.id, coordinator ? COORDINATOR_CARRY_CHARS : undefined)
      : "";
  if (coordinator && subject.kind === "pipeline" && !run.cliSessionId && input.sendInitialPrompt) {
    await coordinatorSessionStarted(ctx.db, subject.feature.id, run);
  }
  const followUp = run.inputFiles?.length && input.sendInitialPrompt ? await withRunInputs(ctx, driver, handle, run) : run.prompt;
  const basePrompt = agentRunPrompt({
    cli: profile.cli,
    followUp,
    stagePrompt: rolePrompt,
    resume,
    compacted,
    role: run.role,
    // A session carried from another stage lacks this stage's instructions. A
    // coordinator's session already has them, whichever model it moved to.
    carried:
      !coordinator && resume && Boolean(run.prompt) && subject.kind === "pipeline" && run.role === "stage"
        ? await sessionCameFromElsewhere(ctx.db, subject.run)
        : false,
  });

  // A fresh session with a history is told the threads too; its first prompt has the rules.
  const standing =
    coordinator && run.prompt && subject.kind === "pipeline" && (resume || compacted)
      ? await coordinatorStanding(ctx, subject.feature, run, projectTools, resume)
      : "";
  // The coordinator hears the project's context on every message, a thread when its session starts.
  const inProject = subject.kind === "pipeline" && run.role === "stage" && (coordinator || Boolean(subject.feature.coordinatorId));
  const context =
    inProject && subject.kind === "pipeline" && input.sendInitialPrompt && (coordinator || !resume)
      ? await projectContextFor(ctx, driver, handle, subject.feature.projectId, run.id, !coordinator)
      : "";
  const workstreamThread = subject.kind === "pipeline" && Boolean(subject.feature.projectSessionId);
  const sessionTools =
    !coordinator && input.projectTools === true && subject.kind === "pipeline" && isSessionCard(subject.feature)
      ? threadTools(workspacePullRequestFile(handle.workdir), workstreamThread)
      : null;
  const toolsVersion = sessionTools ? (workstreamThread ? WORKSTREAM_THREAD_TOOLS_VERSION : 1) : 0;
  // A carried session was just handed the stage prompt, which states the
  // publishing rule.
  const publishingReminder =
    !coordinator && resume && run.prompt && subject.kind === "pipeline" && run.role === "stage" && !basePrompt.includes(rolePrompt)
      ? sessionTools
        ? PUBLISHING_BY_COMMAND_REMINDER
        : PUBLISHING_REMINDER
      : "";
  const toolsReminder =
    sessionTools && resume && run.prompt && !basePrompt.includes(sessionTools) && (await sessionThreadToolsVersion(ctx.db, run)) < toolsVersion
      ? sessionTools
      : "";
  const prompt = [standing, context, basePrompt, !coordinator && resume && run.prompt ? repositoryInstructions(mounted).join("\n") : "", publishingReminder, toolsReminder, input.setupWarning ?
    `Repository dependency setup failed before this turn. Diagnose and repair it inside the sandbox, then continue the task. If it cannot be repaired, explain the blocker and the next step. Do not report checks as passing without running them.\n\n${input.setupWarning}` : ""].filter(Boolean).join("\n\n");

  // Gateway flags follow the profile's args so a profile cannot shadow them.
  const combinedArgs = [...profile.extraArgs, ...(input.mcpArgs ?? [])];
  const commandInput: BuildCommandInput = {
    prompt,
    model: profile.model,
    cwd: workdir,
    ...(run.cliSessionId ? { resumeSessionId: run.cliSessionId } : {}),
    ...(combinedArgs.length ? { extraArgs: combinedArgs } : {}),
    ...(input.credentials ? { credentials: input.credentials } : {}),
    ...(input.customProvider ? { customProvider: input.customProvider } : {}),
    ...(input.browser ? { browser: input.browser } : {}),
  };
  const live = liveSessionFor({ adapter, driver, subject, commandInput, attach: !input.sendInitialPrompt });
  /**
   * The agent may ask a question only on a card's own live stage run, decided
   * on a fresh start.
   */
  if (live && input.sendInitialPrompt && subject.kind === "pipeline" && run.role === "stage") {
    commandInput.askUser = true;
  }
  const liveChannel = live ? new LineChannel() : null;
  /** A reattach opens the wire without the handshake or the prompt. */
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
    threadToolsVersion: input.sendInitialPrompt ? toolsVersion : 0,
  };
}

// Version 1 predates the Workstream checklist command.
const WORKSTREAM_THREAD_TOOLS_VERSION = 2;

async function sessionThreadToolsVersion(db: Db, run: { id: string; featureId: string | null; cliSessionId: string | null }): Promise<number> {
  if (!run.featureId || !run.cliSessionId) return 0;
  const [previous] = await db
    .select({ threadTools: agentRuns.threadTools, version: agentRuns.threadToolsVersion })
    .from(agentRuns)
    .where(and(eq(agentRuns.featureId, run.featureId), eq(agentRuns.cliSessionId, run.cliSessionId), ne(agentRuns.id, run.id)))
    .orderBy(desc(agentRuns.queuedAt))
    .limit(1);
  return previous?.threadTools ? previous.version || 1 : 0;
}

/**
 * Whether the session this run resumes was last used on another stage (see
 * sessionToCarry) or by another agent on the same tool and model, so it lacks
 * this run's instructions.
 */
async function sessionCameFromElsewhere(db: AppContext["db"], run: PipelineRun): Promise<boolean> {
  const [previous] = await db
    .select({ stageId: agentRuns.stageId, agentProfileId: agentRuns.agentProfileId })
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
  return previous !== undefined && (previous.stageId !== run.stageId || previous.agentProfileId !== run.agentProfileId);
}

/**
 * Whether this run's agent holds a live session over stdin: needs an adapter
 * that speaks it and a driver that can attach stdin. A reattach reads what
 * the run row recorded instead of deciding again.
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
 * Shows a stdout line to the live protocol before it is parsed. Replies are
 * written only while this process still speaks for the run.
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
  /** Not awaited: the agent is blocked on the question anyway. */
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

/** The stream ended, so withdraw its questions, after any still being stored. */
async function closeQuestions(ctx: AppContext, runId: string, session: LiveConversationHandle | null): Promise<void> {
  await session?.recorded();
  if (yielded(ctx, runId)) return;
  await withdrawQuestions(ctx.db, runId).catch((err: unknown) => reportLiveQuestionError(ctx, runId, err));
}

function reportLiveQuestionError(ctx: AppContext, runId: string, err: unknown): void {
  console.warn(`could not record a question for run ${runId}:`, err);
  ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "live_question" });
}

/** The raw payload names the question, which tells a console to show it. */
async function sayAsked(ctx: AppContext, runId: string, questionId: string, asked: LiveAsk): Promise<void> {
  const text = asked.questions.length === 1
    ? `The agent is asking: ${asked.questions[0]!.question}`
    : `The agent is asking ${asked.questions.length} questions: ${asked.questions.map((q) => q.question).join(" ")}`;
  await appendRunEvent(ctx, runId, { type: "message", role: "system", text, raw: { bento: "question", questionId } });
}

async function coordinatorPrompt(
  ctx: AppContext,
  subject: PipelineSubject,
  mounted: { name: string; mountPath: string }[],
  toolsReachable: boolean,
  /** A session that follows another one in this chat. */
  replaces: boolean,
): Promise<string> {
  const coordinator = await coordinatorOf(ctx.db, subject.project.id);
  const session = await sessionOf(ctx.db, subject.feature.id);
  const threadId = coordinator ? threadProfileId(coordinator, session?.coordinatorProfileId) : null;
  const [threadAgent] = threadId ? await ctx.db.select({ name: agentProfiles.name }).from(agentProfiles).where(eq(agentProfiles.id, threadId)).limit(1) : [];
  return buildCoordinatorPrompt({
    projectName: subject.project.name,
    repositories: mounted,
    instructions: coordinator?.instructions ?? null,
    threadAgent: threadAgent?.name ?? null,
    memory: coordinator?.memory ?? null,
    // Read before this session's start is stamped: a summary older than the session it replaces is stale.
    summary: replaces && session && !summaryOwed(session) ? session.summary : null,
    maxThreads: coordinator?.maxThreads ?? DEFAULT_MAX_THREADS,
    toolsReachable,
  });
}

async function withRunInputs(
  ctx: AppContext,
  driver: SandboxDriver,
  handle: SandboxHandle,
  run: { id: string; prompt: string | null; inputFiles?: RunInputFile[] | null },
): Promise<string | null> {
  try {
    const placed = await placeRunInputs(ctx, driver, handle, run.inputFiles ?? []);
    await ctx.db.update(agentRuns).set({ inputFiles: null }).where(eq(agentRuns.id, run.id));
    return withAttachedFiles(run.prompt ?? "", placed);
  } catch (err) {
    console.warn(`could not place run ${run.id}'s input files:`, err);
    await appendRunEvent(ctx, run.id, { type: "message", role: "system", text: RUN_INPUTS_NOT_PLACED });
    return run.prompt;
  }
}

async function projectContextFor(ctx: AppContext, driver: SandboxDriver, handle: SandboxHandle, projectId: string, runId: string, thread: boolean): Promise<string> {
  const context = await projectContext(ctx.db, projectId);
  const filesDir = await placeProjectFiles(ctx, driver, handle, context.files).catch(async (err) => {
    console.warn(`could not copy project ${projectId}'s files into run ${runId}'s workspace:`, err);
    await appendRunEvent(ctx, runId, { type: "message", role: "system", text: PROJECT_FILES_NOT_COPIED });
    return null;
  });
  return projectContextPrompt(context, filesDir, thread);
}

async function coordinatorStanding(
  ctx: AppContext,
  feature: { id: string; projectId: string },
  run: { id: string; queuedAt: Date },
  toolsReachable: boolean,
  resume: boolean,
): Promise<string> {
  const coordinator = await coordinatorOf(ctx.db, feature.projectId);
  const session = await sessionOf(ctx.db, feature.id);
  // A person's edit reaches a running session once: with the first run after it.
  const [previous] =
    resume && coordinator?.memoryEditedAt
      ? await ctx.db
          .select({ queuedAt: agentRuns.queuedAt })
          .from(agentRuns)
          .where(and(eq(agentRuns.featureId, feature.id), ne(agentRuns.id, run.id), lte(agentRuns.queuedAt, run.queuedAt)))
          .orderBy(desc(agentRuns.queuedAt))
          .limit(1)
      : [];
  const memoryEdited = Boolean(coordinator?.memoryEditedAt && previous && coordinator.memoryEditedAt > previous.queuedAt);
  const nearlyFull =
    resume && session && summaryOwed(session)
      ? (await coordinatorSessionFill(ctx.db, feature.id, ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS)) >= COORDINATOR_SUMMARY_AT
      : false;
  return coordinatorResumePreamble({
    instructions: resume ? coordinator?.instructions ?? null : null,
    memory: memoryEdited ? coordinator?.memory?.trim() || "(The person cleared it.)" : null,
    threads: await listThreads(ctx.db, feature.projectId),
    toolsReachable: resume && toolsReachable,
    askSummary: nearlyFull,
  });
}

async function buildSubjectPrompt(
  ctx: AppContext,
  subject: RunSubject,
  mounted: { name: string; mountPath: string; testCommand?: string | null }[],
  handle: SandboxHandle,
  cardTools: boolean,
  planSources: PlanSource[] = [],
  /** The run holds the project's commands, which for a session is the one that opens its pull request. */
  projectTools = false,
): Promise<string> {
  const pullRequest =
    subject.kind === "pipeline"
      ? { template: await pullRequestTemplateFor(ctx, subject.feature.organizationId), file: workspacePullRequestFile(handle.workdir) }
      : undefined;
  if (subject.kind === "pipeline" && pullRequest && isSessionCard(subject.feature)) {
    return buildSessionPrompt(
      mounted,
      { name: subject.profile.name, skill: subject.profile.skill },
      `${handle.workdir}/${WORKSPACE_ARTIFACT_DIR}`,
      cardTools,
      projectTools ? threadTools(pullRequest.file, Boolean(subject.feature.projectSessionId)) : null,
      pullRequest,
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
      pullRequest,
    );
  }
  const agent = { name: subject.profile.name, skill: subject.profile.skill };
  /**
   * Each swarm role gets its own prompt. A worker given the planner's
   * decomposes the goal instead of working its leaf.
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
  /* A sub planner given the opening prompt would rewrite the whole tree. */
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
  /* The final check gets the judge's prompt: a check must change nothing. */
  if (subject.run.role === "judge" && subject.task) {
    /*
     * The judge and completion command may have been cleared since the check
     * was planned. It still gets an empty check rather than the planner's
     * prompt.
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
    /* Sent on every planner turn, for a fresh session. */
    planMode: subject.swarm.planMode,
    planSources,
    planSourceDir: planSourceDirOf(handle, planSources),
    /* Only on the planner's first turn; a wake carries what changed. */
    startBranch: await startBranchState(ctx, subject),
  });
}

/**
 * What the swarm's starting branch holds, for the planner's first prompt, or
 * null. Read by the server: the GitHub credential never enters a sandbox.
 * Never fails a run.
 */
async function startBranchState(
  ctx: AppContext,
  subject: RunSubject & { kind: "swarm" },
): Promise<StartBranchState | null> {
  const branch = subject.swarm.startBranch;
  if (!branch || subject.task) return null;
  // Only the first planner turn.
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
    // The planner still has to know its tasks do not start from the default
    // branch.
    return { branch, commits: [], pullRequests: [] };
  }
  return { branch, commits, pullRequests };
}

/**
 * Reads only: anything that commits goes through the landing helpers, which
 * set an identity.
 */
const runGit = promisify(execFileCb);

const START_BRANCH_COMMITS = 20;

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
    // A branch this host never fetched, or a clone driver.
    return [];
  }
}

/**
 * The swarm's branch, read out of the machine that holds it, for a worker on
 * a clone driver. Errors rather than falling back to the default branch.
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
      // The wake marked the row destroyed; the branch comes from GitHub
      // below.
      if (!(err instanceof SandboxGone)) throw err;
    }
  }
  // The swarm's machine is gone, so read its branch back from GitHub.
  const bundles = await remoteBranchBundles(ctx, {
    organizationId: swarm.organizationId,
    branch: swarm.branchName ?? swarmBranchName(swarm.slug),
    pushedHeads: swarm.pushedHeads,
    repoRows,
  });
  // Nothing on GitHub: fine when nothing has landed, lost when something has.
  if (bundles.size === 0 && (await swarmHasLandedWork(ctx, swarm.id))) throw new SwarmBranchLost(swarm.id);
  return bundles;
}

/**
 * The swarm's branch was lost with its machine after tasks landed, and GitHub
 * holds no copy. The run is refused before a machine is made.
 */
export class SwarmBranchLost extends Error {
  readonly swarmId: string;

  constructor(swarmId: string) {
    super(SWARM_BRANCH_LOST_MESSAGE);
    this.name = "SwarmBranchLost";
    this.swarmId = swarmId;
  }
}

async function swarmHasLandedWork(ctx: AppContext, swarmId: string): Promise<boolean> {
  const [landed] = await ctx.db
    .select({ id: swarmLandings.id })
    .from(swarmLandings)
    .where(and(eq(swarmLandings.swarmId, swarmId), eq(swarmLandings.status, "landed")))
    .limit(1);
  return Boolean(landed);
}

/**
 * Includes the binary of every agent an earlier run of the task used: a
 * reassigned leaf leaves the old agent's process running.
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
 * The swarm's branch from GitHub, for remaking the swarm's machine after it
 * was destroyed. Throws SwarmBranchLost rather than letting a fresh clone
 * lose landed work.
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
     * Once work has landed, ask the provider whether the machine the row
     * names is really there.
     */
    if (!(await swarmHasLandedWork(ctx, swarm.id))) return {};
    try {
      await wakeSwarmSandbox(ctx, row, swarm, swarm.plannerProfileId);
      return {};
    } catch (err) {
      if (!(err instanceof SandboxGone)) {
        // A provider that could not answer is asked again by provisioning.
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
 * The card's branch read back from GitHub, for a card with no machine whose
 * branch Bento pushed. A branch already contained in the base is not
 * restored.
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

/**
 * Writes a copy of each plan source into the workspace and records its path.
 * A failed write fails the run; a driver without stdin leaves the sources
 * with no path.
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
 * A swarm remembers the branch and machine its first run got, so later steps
 * need not rebuild names from a slug that may have been renamed.
 */
async function recordSwarmWorkspace(
  ctx: AppContext,
  subject: RunSubject & { kind: "swarm" },
  sandboxId: string,
  branch: string,
): Promise<void> {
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

/** A lookup that errors reads as no. */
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
    /**
     * Set only by a path that knows Bento or the sandbox failed the run,
     * which is then not billed.
     */
    fault?: RunFault | undefined;
  },
  exitCode: number | null,
  /**
   * A run a person interrupted and then left: cancelled with no error, but
   * billed and recorded like a finished run.
   */
  { stopped = false }: { stopped?: boolean } = {},
): Promise<void> {
  // Ending runs belongs to the successor once shutdown starts, and to the
  // adopter once a run was adopted.
  if (yielded(ctx, runId)) return;
  const status = stopped ? "cancelled" : outcome.ok ? "succeeded" : "failed";
  /**
   * A run the model proxy failed under is Bento's failure, read from the
   * grant's stamp and never from the run's words. A fault the caller already
   * knew stands.
   */
  if (!outcome.ok && !stopped && outcome.fault === undefined && (await proxyFailedUnder(ctx, runId))) {
    outcome = { ...outcome, fault: "bento" };
  }
  // A stop is billed for the work before it.
  const billable = stopped || isBillable(outcome);
  /**
   * The cost is worked out first and written in the statement that closes the
   * run, so no reader sees a finished run that cost nothing.
   */
  const charge = billable
    ? await chargeForRun(ctx.db, runId, outcome).catch((err: unknown) => {
        // A ledger failure must not fail a finished run; its cost reads as
        // not recorded.
        console.warn(`could not work out what run ${runId} cost:`, err);
        ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
        return null;
      })
    : null;
  /**
   * Compare-and-set: only whoever closes the run writes the rest. During a
   * restart two loops can briefly drive one run.
   */
  const [closed] = await ctx.db
    .update(agentRuns)
    .set({
      status,
      endedAt: new Date(),
      billable,
      exitCode,
      /**
       * Only when the agent reported one: a null here would erase a still
       * valid session id.
       */
      ...(outcome.sessionId !== undefined ? { cliSessionId: outcome.sessionId } : {}),
      /** A reported price or an estimate from reported tokens; null means unknown. */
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
    .returning({ id: agentRuns.id, swarmId: agentRuns.swarmId, swarmTaskId: agentRuns.swarmTaskId, featureId: agentRuns.featureId });
  if (!closed) return;
  /*
   * Behind the compare and set, so a run is charged once. A rollup failure
   * never fails the run.
   */
  if (charge) {
    await applyRunCharge(ctx.db, closed, charge).catch((err: unknown) => {
      console.warn(`could not add run ${runId} to its swarm's ledger:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
    });
  }
  // Behind the compare and set, so it fires once. A failure here never fails
  // the close.
  await revokeRunGrant(ctx, runId);
  await announceRunFinished(ctx, runId, status, billable);

  /**
   * The reason goes into the transcript, the one thing every client shows,
   * unless the agent's own final result already carried error text.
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

  // Wakes every open stream for this run.
  ctx.bus.emitRunDone(runId, status);

  // Unconfirmed messages go back first, so the delivery below hands them to
  // the next run.
  await requeueUndelivered(ctx.db, runId);
  if (closed.swarmId) await requeueUndeliveredNodeMessages(ctx.db, runId);
  await deliverQueuedMessage(ctx, runId);
  if (closed.featureId) await threadChanged(ctx, closed.featureId);

  // A stop posts nothing, like a cancel.
  if (!stopped) await queueRunFinishedSlack(ctx, runId);
}

/**
 * Delivers messages that arrived during the run as one follow-up run, oldest
 * first. A cancel counts as an ending. Claims lock rows, so racing terminal
 * paths deliver each message once.
 */
export async function deliverQueuedMessage(ctx: AppContext, runId: string): Promise<void> {
  const [run] = await ctx.db.select().from(agentRuns).where(eq(agentRuns.id, runId));
  // Only a card has parked messages.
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
   * A send-back moved the card to another stage: parked messages wait for the
   * person to start that conversation. Backlog (currentStageId null) is not a
   * stage change.
   */
  if (feature.currentStageId && run.stageId !== feature.currentStageId) {
    await requeueMessages(ctx.db, ids);
    return;
  }
  // With no checkout a follow-up run would be cancelled at once, so the
  // messages wait.
  if (!(await projectHasRepositories(ctx.db, feature.projectId))) {
    await requeueMessages(ctx.db, ids);
    return;
  }

  /**
   * A judge is not the conversation: the follow-up continues the newest
   * non-judge run's agent and session, unless the card has moved stages.
   */
  const conversation = run.role === "judge" ? await latestConversationRun(ctx.db, run.featureId) : run;
  const source = await coordinatorFollowUp(ctx.db, feature, await resolveFollowUpRun(ctx.db, feature, conversation ?? run), ctx.env.BENTO_COORDINATOR_ROLLOVER_TOKENS);

  // The continuation acts as the newest message's author, so a per-user MCP
  // server serves the sender's own connection.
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
    await requeueMessages(ctx.db, ids);
    return;
  }
  // The card was deleted meanwhile.
  if (next === "gone") return;
  if ("outOfCompute" in next) {
    // Out of compute: back to queued. The stranded sweep retries.
    await requeueMessages(ctx.db, ids);
    return;
  }
  // Delivered: the messages are now this run's prompt.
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
 * Boot sweep for messages with no owner: a claim whose process died, or sent
 * rows whose run ended without putting them back. Both go back to queued,
 * then idle cards holding queued messages get a delivery.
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
    if (!lastRun) continue;
    // An active run's own end delivers.
    if ((ACTIVE_RUN_STATUSES as readonly string[]).includes(lastRun.status)) continue;
    await deliverQueuedMessage(ctx, lastRun.id);
  }
}

/**
 * One line of what the agent said, for a card face. Assistant and system
 * messages only.
 */
export function runOutputPreview(event: { type: string; role?: string; text?: string }): string | null {
  if (event.type !== "message") return null;
  if (event.role !== "assistant" && event.role !== "system") return null;
  const line = (event.text ?? "").replaceAll(/\s+/g, " ").trim();
  if (!line) return null;
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** Failure text can be agent stderr: unbounded and untrusted. */
const ERROR_PROPERTY_CAP = 500;

/** Null when the run never started, so averages are not dragged down by zeros. */
export function runDurationSeconds(startedAt: Date | null, endedAt: Date | null): number | null {
  if (!startedAt || !endedAt) return null;
  const seconds = (endedAt.getTime() - startedAt.getTime()) / 1000;
  return seconds < 0 ? null : Math.round(seconds * 1000) / 1000;
}

/**
 * The one builder of the "agent run finished" event, shared with the runner
 * report route. Reads the persisted row. Awaited, because a detached capture
 * raced the shutdown flush.
 */
export async function captureRunFinished(
  ctx: AppContext,
  runId: string,
  status: "succeeded" | "failed" | "cancelled",
): Promise<void> {
  const analytics = ctx.analytics;
  if (!analytics) return;
  try {
    /** Left joins: a swarm's run has no feature. */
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
        // The profile is editable and not snapshotted, so this is the profile
        // as the run ends.
        agent_profile_id: row.agentProfileId,
        harness: row.harness,
        model: row.model,
        duration_seconds: runDurationSeconds(row.startedAt, row.endedAt),
        cost_usd: row.costUsd === null ? null : Number(row.costUsd),
        num_turns: row.numTurns,
        exit_code: row.exitCode,
        // Capped: agent output does not belong in a third party analytics
        // store.
        error: row.error === null ? null : row.error.slice(0, ERROR_PROPERTY_CAP),
      },
    });
  } catch (err) {
    console.warn(`could not record analytics for run ${runId}:`, err);
  }
}

/**
 * Announces a finished run to billing (fire and forget, so an unreachable
 * billing module cannot fail a finished run) and to analytics (awaited, to
 * stay ahead of the follow-up run's "started" and inside the shutdown flush).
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

export async function markCancelled(ctx: AppContext, runId: string): Promise<void> {
  /**
   * Charged the way finishRun does, before the compare and set. A stopped run
   * with no cost data stays unreported.
   */
  const charge = await chargeForRun(ctx.db, runId, {}).catch((err: unknown) => {
    console.warn(`could not work out what cancelled run ${runId} cost:`, err);
    ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "ledger" });
    return null;
  });
  const [closed] = await ctx.db
    .update(agentRuns)
    // No error: clients render run.error as a failure reason.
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
    // Same compare-and-set as finishRun.
    .where(and(eq(agentRuns.id, runId), inArray(agentRuns.status, ACTIVE_RUN_STATUSES)))
    .returning({ id: agentRuns.id, swarmId: agentRuns.swarmId, swarmTaskId: agentRuns.swarmTaskId });
  if (!closed) return;
  // Behind the compare and set, so a run is charged once.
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
  if (closed.swarmId) await requeueUndeliveredNodeMessages(ctx.db, runId);
  await deliverQueuedMessage(ctx, runId);
  /*
   * Not every caller settles after this, so tick the swarm here. The tick is
   * keyed by the swarm, so a duplicate costs nothing.
   */
  if (closed.swarmId) {
    await enqueueSwarmTick(ctx, closed.swarmId).catch((err: unknown) => {
      console.warn(`could not tick swarm ${closed.swarmId} after cancelling run ${runId}:`, err);
      ctx.analytics?.captureException(err, null, null, { run_id: runId, source: "swarm_tick" });
    });
  }
}

/**
 * Recovers the runs the previous process left behind. A run's exec stream,
 * abort handle and stdin live in process memory, so a deploy strands its row.
 * Where the driver can attach and the agent is still running, boot
 * reattaches; otherwise the run is closed as interrupted. Runner-executed
 * runs report for themselves.
 */
export async function recoverInterruptedRuns(ctx: AppContext): Promise<void> {
  await adoptOrphanedRuns(ctx);

  await sweepStrandedMessages(ctx);

  /**
   * Runs that never started go back on the queue; executeRun's atomic claim
   * makes a duplicate job a no-op.
   */
  await requeueWaitingRuns(ctx);
}

/**
 * Takes over every server run whose lease lapsed (run-ownership.ts) and
 * follows it into its sandbox or closes it. Each adoption is a compare and
 * set on the stale lease. Both boards.
 */
export async function adoptOrphanedRuns(ctx: AppContext): Promise<{ resumed: number; closed: number }> {
  if (ctx.draining) return { resumed: 0, closed: 0 };
  const orphans = await orphanedRuns(ctx);
  // A web process drives no runs but can win the shared reap job, so it
  // announces each orphan as released and a worker adopts.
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
      // Found through the run's own link: sandboxes has no unique index on
      // external_id.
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
      // Released, not closed: a failed lookup usually means the database is
      // unwell. The next sweep tries again.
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
     * Fire and forget: a resume lasts as long as the agent does. Every
     * failure inside falls back to the interrupted close.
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
 * Closes one orphaned run as interrupted. Compare-and-set on the status,
 * since the run may have finished meanwhile.
 */
/**
 * Whether a run's agent never started: never exec'd, and only the executor's
 * own lines in its transcript.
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
  // A restart is Bento's, so neither case is billed. Only a run whose agent
  // never started is handed back as a sandbox failure to restart.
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
      // The column the team's hours and a swarm's spend read.
      billable,
    })
    .where(and(eq(agentRuns.id, run.id), inArray(agentRuns.status, ["starting", "running"])))
    .returning({ id: agentRuns.id });
  if (!closed) return;
  // Otherwise the grant would outlive the run until its TTL.
  await revokeRunGrant(ctx, run.id);

  // Behind the compare-and-set: only the path that closed the run announces
  // it.
  await announceRunFinished(ctx, run.id, "failed", billable);

  await appendRunEvent(ctx, run.id, {
    type: "message",
    role: "system",
    text: how.transcript,
  });
  // Lets a stream that reconnected before recovery close.
  ctx.bus.emitRunDone(run.id, "failed");

  /**
   * A card announces, delivers parked messages, tells Slack and re-evaluates
   * its gate; a swarm enqueues a tick. A run whose card or swarm is gone
   * still ends.
   */
  const subject = await describeRunSubject(ctx, run).catch(() => null);
  if (!subject) {
    /*
     * The swarm may still be there when only something the subject reads is
     * gone, so tick it.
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
 * Minutes a run may go without a transcript line before its agent has spoken.
 * Longer than the longest silent step, a setup command (twenty minutes).
 */
export const STALLED_RUN_MIN = 30;

/** The prefix is what the infra rules match. The rest says how far the run got. */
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

function isTextModeCli(cli: string): boolean {
  try {
    return !announcesLaunchOnFirstEvent(getAdapter(cli as Parameters<typeof getAdapter>[0]));
  } catch {
    return false;
  }
}

/**
 * Closes server runs that stalled before their agent said anything: a handler
 * hung in a sandbox call that never answers, which nothing else ends. Only
 * runs whose transcript holds the executor's own lines alone, and never a
 * text-mode agent once exec'd. Closed as the sandbox's failure with
 * SANDBOX_STALLED_AGENT_PREFIX, so it is unbilled and a swarm restarts it.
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
    // A handler still waiting on the sandbox stops at its next compare and
    // set. One that already spawned here is aborted.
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

/** Minutes a running agent may be quiet before its machine is asked whether it is up. */
export const QUIET_RUN_CHECK_MIN = 10;

export const SANDBOX_STOPPED_RUN_ERROR = `${SANDBOX_STOPPED_AGENT_PREFIX}, so the run ended. Run again to continue.`;
const SANDBOX_STOPPED_RUN_TRANSCRIPT =
  "The sandbox stopped while this run was working, so the run ended here. Send a message to pick up where it left off.";

/**
 * Closes running server runs whose machine is down. Only a provider answer of
 * "stopped" or "gone" closes one; a failed lookup is no answer.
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
    // Closed first, so the aborted loop loses the compare and set instead of
    // recording a cancel.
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
 * Minutes a server run may sit queued before its run.execute job is presumed
 * lost and sent again.
 */
export const QUEUED_RUN_REQUEUE_MIN = 10;

/**
 * Sends run.execute again for server runs queued too long: the job can be
 * lost after the row commits. Safe to send twice, because executeRun claims
 * with a compare and set.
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
 * Follows a run into its sandbox after a restart: the stream, abort handle
 * and live stdin are rebuilt around the surviving agent session. Nothing is
 * provisioned or resolved again, so a secret rotated during the deploy cannot
 * fail the run.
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
  // Resume needs attach, and attach drivers publish through the handle, so
  // worktreePath is never read.
  const prepared: PreparedRepository[] = repoRows.map((r) => ({
    name: r.name,
    localPath: r.localPath,
    worktreePath: "",
  }));

  // The sandbox still holds the gateway token from the run's first life. The
  // flags are reproduced from the existing grant, never re-minted, and the
  // grant is extended to cover the remaining budget.
  const grantUses = await runGrantUses(ctx, run.id);
  const grantServers = adapter.mcp ? grantUses?.serverIds ?? [] : [];
  const mcpArgs = grantServers.length > 0 ? adapter.mcp?.extraArgs?.() ?? [] : [];

  const { argv, live, liveChannel, wire, workdir } = await buildRunCommand(ctx, {
    driver,
    subject,
    adapter,
    prepared,
    handle,
    // The process consumed its prompt in its first life.
    sendInitialPrompt: false,
    mcpArgs,
    // Reproduced from the grant, so both halves of the session agree on the
    // tools.
    cardTools: grantServers.includes(BENTO_SERVER_ID),
    ...(run.personalAccountId && profile.cli === "pi" && grantUses?.modelCredentials.includes("BENTO_PERSONAL_CODEX")
      ? { credentials: { BENTO_PERSONAL_PROVIDER: "openai-codex" } } : {}),
  });

  // What is left of the run's budget, with a floor of a minute to reach a
  // result.
  const timeoutMs = Math.max(
    60_000,
    ctx.env.BENTO_RUN_TIMEOUT_MIN * 60_000 - (run.startedAt ? Date.now() - run.startedAt.getTime() : 0),
  );
  if (grantUses && (grantServers.length > 0 || grantUses.modelCredentials.length > 0)) {
    await extendRunGrant(ctx, run.id, timeoutMs + 60 * 60_000);
  }

  // Attach before touching shared state or the transcript.
  const controller = new AbortController();
  // Docker's detached exec records output under a stable run key, so replay
  // starts after the last committed event. Earlier events still inform the
  // outcome.
  const durableEvents = driver.provider === "docker"
    ? (await ctx.db.select({ payload: runEvents.payload }).from(runEvents)
        .where(eq(runEvents.runId, run.id)).orderBy(asc(runEvents.seq)))
        .map((row) => row.payload as AgentEvent & { sandboxCursor?: number })
        .filter((event) => typeof event.sandboxCursor === "number")
    : [];
  const afterCursor = Math.max(0, ...durableEvents.map((event) => event.sandboxCursor ?? 0));
  /** Retried: a rejection means "could not ask", not "no session". Null is conclusive. */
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

  // The cancel route may have fired before the controller was registered.
  // Abort and drain so the kill concludes.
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
   * A run from before the sandbox_provider column records the driver it
   * reattached to. Best effort.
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
  if (live && liveChannel && wire) {
    const conversation = withTurnCapture(
      await liveConversationFor(ctx, subject, driver),
      run.id,
      async () => {
        await settleFollowUpBranch(ctx, { driver, handle, runId: run.id, subject, repoRows });
        await captureRunArtifacts(ctx, artifactCapture(ctx, run.id, subject, driver, handle, repoRows));
      },
    );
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
      onTurnState: (state) => announceTurn(ctx, run.id, state),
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
  // As in executeRun: an adoption elsewhere clears the hold timer here.
  ownershipOf(ctx).onDisown.set(run.id, () => liveSession?.detach());

  // If the last committed event completed a live turn just before the deploy,
  // rebuild the conversation's idle state from it. confirmDelivered is safe
  // to repeat.
  const lastCommittedResult = durableEvents.findLast((event) => event.type === "result");
  if (lastCommittedResult?.type === "result" && liveSession) {
    await confirmDelivered(ctx.db, run.id);
    await onTurnFinished(lastCommittedResult.ok);
  }

  /**
   * What the agent said during the deploy reached no transcript, so it is
   * read back from the CLI's session record before the live stream is
   * consumed. The same ids then drop replayed lines (a snapshot; see
   * loadPersistedIds).
   */
  const recovery = adapter.sessionRecovery ?? null;
  // Best effort: a failed read costs the filter, not the run. Docker replays
  // from its durable cursor instead.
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
        // A draining or disowned process only consumes.
        if (yielded(ctx, run.id)) return;
        // An init here is the sandbox replaying the first life's.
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
    // A draining or disowned process leaves the run to its owner.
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

async function requeueWaitingRuns(ctx: AppContext): Promise<void> {
  const parked = await ctx.db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .where(and(eq(agentRuns.executor, "server"), eq(agentRuns.status, "queued")));
  for (const row of parked) {
    await enqueueRun(ctx, row.id);
  }
}

/** A turn's start or end, for the run's viewers and for the board, which shows a held agent as waiting. */
function announceTurn(ctx: AppContext, runId: string, state: TurnState): void {
  ctx.bus.emitRunTurn(runId, state);
  void ctx.db
    .select({ featureId: features.id, projectId: features.projectId })
    .from(agentRuns)
    .innerJoin(features, eq(features.id, agentRuns.featureId))
    .where(eq(agentRuns.id, runId))
    .then(([owner]) => {
      if (owner) ctx.bus.emitBoardEvent({ type: "run_updated", projectId: owner.projectId, featureId: owner.featureId, runId, status: "running" });
    })
    .catch(() => {});
}

export async function registerJobs(ctx: AppContext): Promise<void> {
  /**
   * Requests to whichever process drives a run arrive here from the bus. See
   * run-ownership.ts.
   */
  // One sweep at a time.
  const adopt = coalesced(async () => {
    await adoptOrphanedRuns(ctx);
  });
  ctx.bus.onRunControl((control) =>
    handleRunControl(ctx, control, {
      adopt,
      // The tick runs in the process that holds the planner's session, so
      // deliverPlannerWake finds it waiting.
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
   * "short" with the swarm id as singleton key makes a burst of events one
   * tick. A running tick does not swallow the next.
   */
  await ctx.boss.createQueue(SWARM_TICK_QUEUE, { name: SWARM_TICK_QUEUE, policy: "short" });
  /** "short" keyed by landing id, so a waiting landing is not queued twice. */
  await ctx.boss.createQueue(SWARM_LAND_QUEUE, { name: SWARM_LAND_QUEUE, policy: "short" });
  // "short" keyed by what is pushed.
  await ctx.boss.createQueue(SWARM_PUSH_QUEUE, { name: SWARM_PUSH_QUEUE, policy: "short" });
  await ctx.boss.createQueue(SWARM_START_OVER_QUEUE, { name: SWARM_START_OVER_QUEUE, policy: "short" });
  await ctx.boss.createQueue(HIBERNATE_SANDBOX_QUEUE);
  await ctx.boss.createQueue(MODAL_SWEEP_QUEUE);

  await recoverInterruptedRuns(ctx);
  /**
   * Landings the previous process was holding: nothing else in that swarm can
   * land until they finish. Re-running a landing is safe. Before the ticks,
   * so the first tick reads a draining queue.
   */
  const claimed = await resumeClaimedLandings(ctx);
  if (claimed > 0) console.log(`resumed ${claimed} landing(s) a restart left claimed`);
  /**
   * The push worker starts on first use, so start it for pushes a restart
   * left waiting.
   */
  if ((await ctx.boss.getQueueSize(SWARM_PUSH_QUEUE, { before: "active" })) > 0) await ensureSwarmPushWorker(ctx);
  /**
   * Every live swarm gets one tick after recovery, once the previous
   * process's runs are closed or reattached. This also starts the tick
   * worker.
   */
  const ticked = await tickAllLiveSwarms(ctx);
  if (ticked > 0) console.log(`queued a tick for ${ticked} live swarm(s)`);

  /**
   * A second pass once every lease live at boot could have lapsed: a process
   * killed outright holds a fresh lease for up to RUN_LEASE_MS.
   */
  setTimeout(() => {
    adoptOrphanedRuns(ctx).catch((err: unknown) => {
      console.warn("the post-boot adoption pass did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { source: "run_adopt" });
    });
  }, RUN_LEASE_MS + RUN_HEARTBEAT_MS).unref();

  /**
   * Sequential: housekeeping should not compete with agents for the
   * provider's rate limit.
   */
  await ctx.boss.work<{ featureId?: string; swarmId?: string; swarmTaskId?: string }>(REAP_SANDBOX_QUEUE, { batchSize: 1 }, captureJobErrors(ctx.analytics, REAP_SANDBOX_QUEUE, async (jobs) => {
    // The id the job carries says whose machine it is: a card's, a swarm's,
    // or a leaf worker's.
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
       * Nightly as well as at boot. Each step runs on its own, so one failing
       * does not skip the rest.
       */
      const steps: [string, () => Promise<void>][] = [
        ["swarm_reap", () => reapFinishedSwarmSandboxes(ctx)],
        ["session_auto_archive", () => archiveIdleSessions(ctx)],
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
  void archiveIdleSessions(ctx).catch((err: unknown) => {
    console.warn("the idle session archive sweep did not finish:", err);
    ctx.analytics?.captureException(err, null, null, { source: "session_auto_archive" });
  });
  /** Not awaited: reclaiming machines must not delay boot. */
  void reapFinishedSandboxes(ctx)
    .catch((err: unknown) => {
      console.warn("the sandbox sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "sandbox.sweep" });
    })
    .then(() => reapIdleCardSandboxes(ctx))
    .catch((err: unknown) => {
      console.warn("the idle card sandbox sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "sandbox.sweep", source: "card_idle_reap" });
    });

  /**
   * One single-job worker per slot, so a long run never holds other slots
   * idle. The workers poll slowly and enqueueRun wakes them by id.
   */
  ctx.runWorkers = [];
  for (let slot = 0; slot < runSlots(ctx.env); slot++) {
    const workerId = await ctx.boss.work<{ runId: string }>("run.execute", { batchSize: 1, pollingIntervalSeconds: RUN_WORKER_POLL_SECONDS }, async (jobs) => {
      for (const job of jobs) {
        // A retried job for a run this process already drives returns at once
        // and must not release the run: that would stop the heartbeat under a
        // live agent.
        const heldBefore = ownershipOf(ctx).owned.has(job.data.runId);
        try {
          await executeRun(ctx, job.data.runId);
        } catch (err) {
          // finishRun never reaches this path, so drop the draft here.
          ctx.bus.dropRunDraft(job.data.runId);
          console.error(`run.execute ${job.data.runId} failed:`, err);
          ctx.analytics?.captureException(err, null, null, { queue: "run.execute", run_id: job.data.runId });
          throw err;
        } finally {
          // Only the invocation that took the run releases it.
          if (!heldBefore) releaseRun(ctx, job.data.runId);
        }
      }
    });
    ctx.runWorkers.push(workerId);
  }

  /** Requeues runs a runner claimed but never reported on. */
  await ctx.boss.schedule("runner.reap", "*/5 * * * *");
  await ctx.boss.work("runner.reap", captureJobErrors(ctx.analytics, "runner.reap", async () => {
    await pruneSandboxUsage(ctx);
    // The backstop for a thread report no event delivered.
    await tellAllCoordinators(ctx);
    await finishMergedSessions(ctx);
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
      // The update filtered to pipeline runs; this narrows the type.
      .then((rows) => rows.map(asPipelineRun));
    // Explains why the card went from "starting" back to "queued".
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

    // On this schedule rather than a new one: every scheduled job is a poll.
    await reapStalledRuns(ctx);
    await reapRunsWithStoppedSandbox(ctx);
    await requeueStrandedRuns(ctx);
    // Runs whose owner's lease ran out are reattached here.
    await adoptOrphanedRuns(ctx);
  }));

  /**
   * The swarm tick worker is not registered here: it polls every two seconds
   * and most deployments have no swarm. The first tick starts it
   * (ensureSwarmTickWorker).
   */

  // Interactive pace: this is what moves a card once its run ends.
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

  // Safety net for gates whose inputs change without a webhook.
  await ctx.boss.createQueue("gate.sweep");
  await ctx.boss.schedule("gate.sweep", "*/5 * * * *");
  await ctx.boss.work("gate.sweep", captureJobErrors(ctx.analytics, "gate.sweep", async () => {
    /**
     * Only cards whose gate can change with no event: a command, GitHub
     * checks or review threads, a judge.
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
     * Also here: a message parked for lack of compute has no run whose finish
     * would deliver it.
     */
    await sweepStrandedMessages(ctx).catch((err: unknown) => {
      console.warn("the stranded message sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "gate.sweep" });
    });
    // Reclaims rows only; the terminal paths already revoked them.
    await sweepExpiredGrants(ctx).catch((err: unknown) => {
      console.warn("the expired MCP grant sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "gate.sweep" });
    });
    // /register takes no session, so this sweep is what bounds that table.
    await sweepExpiredOAuth(ctx).catch((err: unknown) => {
      console.warn("the expired MCP OAuth sweep did not finish:", err);
      ctx.analytics?.captureException(err, null, null, { queue: "gate.sweep" });
    });
  }));

  /** A gauge of runs waiting for a worker, skipped when analytics is off. */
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
 * A failed sandbox command carries its output on the error, not in its
 * message. Duck typed: the server does not import the drivers' SDKs.
 */
function describeSandboxError(err: unknown): string {
  // A plain Error is shown as its sentence; a driver's own subclass keeps its
  // name.
  const base =
    err instanceof SandboxDriverUnavailable || (err instanceof Error && err.name === "Error")
      ? err.message
      : String(err);
  if (typeof err !== "object" || err === null) return base;
  const { stderr, stdout } = err as { stderr?: unknown; stdout?: unknown };
  const output = [stderr, stdout].find((value) => typeof value === "string" && value.trim() !== "");
  if (typeof output !== "string") return base;
  // The last lines only, minus the final one when the message already quotes
  // it.
  const lines = output.trim().split("\n").slice(-20);
  const last = lines.at(-1)?.trim();
  if (last && base.endsWith(last)) lines.pop();
  if (lines.length === 0) return base;
  return `${base}\n${lines.join("\n")}`;
}

function withDockerCursor(event: AgentEvent, cursor: number | undefined): AgentEvent {
  return cursor === undefined ? event : { ...event, sandboxCursor: cursor } as unknown as AgentEvent;
}
