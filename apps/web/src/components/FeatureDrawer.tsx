import { isSandboxCapacityError } from "@bento/core";
import { CapacityNotice } from "./CapacityNotice.js";
import { lazy, Suspense, useEffect, useId, useRef, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import { ProviderMark } from "./ProviderMark.js";
import { AgentSession } from "./AgentSession.js";
import { criterionName, isSessionCard, useDismissable } from "./ui.js";
import { useToast } from "./Toasts.js";
import { captureArtifactOpened } from "../posthog.js";
import { ConfirmDialog, PromptDialog } from "./PromptDialog.js";
import { ApiError } from "@bento/api-client";
import type {
  AgentProfile,
  AgentRun,
  BentoClient,
  Feature,
  FeatureChanges,
  FeatureEvent,
  FeatureCheckStatus,
  FeatureMergeStatus,
  FeaturePullRequestRecord,
  FeaturePullRequestStatus,
  FeaturePullRequest,
  GateState,
  Repository,
  RelatedGroup,
  RunArtifact,
  Stage,
} from "@bento/api-client";

// Lazy: the viewer carries the markdown renderer and mermaid, which most
// drawers never need.
const ArtifactViewer = lazy(() =>
  import("./ArtifactViewer.js").then((m) => ({ default: m.ArtifactViewer })),
);
// Lazy for the same reason: only a split card needs it.
const RelatedCardsDialog = lazy(() =>
  import("./RelatedCards.js").then((m) => ({ default: m.RelatedCardsDialog })),
);
import {
  actorDisplayName,
  historyTriggerLabel,
  isSpendRun,
  needsSendBackPrompt,
  parentDeleteRefusal,
  SEND_BACK_NOTICE,
  withProviderOutageAdvice,
  type AgentEvent,
} from "@bento/core";
import { linkifiedError } from "../error-text.js";
import { deleteConsequences } from "./delete-consequences.js";
import { descriptionText, hasDescription, needsClamp } from "../card-description.js";
import { useBetaTesters } from "../beta.js";
import { ChatSkeleton, Skeleton } from "./Skeleton.js";
import { ReviewHandoff } from "./ReviewHandoff.js";
import { ConversationPlacement } from "./ConversationPlacement.js";
import { REPOSITORY_SETUP_ACTION, REPOSITORY_SETUP_MESSAGE, repositoriesMissing } from "../repository-setup.js";

interface DrawerProps {
  client: BentoClient;
  feature: Feature;
  chatHost?: HTMLElement | null;
  initialTab?: "overview" | "activity";
  stages: Stage[];
  profiles: AgentProfile[];
  runsVersion: number;
  onClose: () => void;
  onChanged: () => void;
  /** Said before the request: the board stream reports the removal first. */
  onDeleting: (featureId: string | null) => void;
  onDeleted: (featureId: string) => void;
  /** Opens another card in this drawer; the board scrolls it into view. */
  onSelectFeature: (featureId: string) => void;
  onEvent: (featureId: string, event: AgentEvent) => void;
  onOpenRepositories?: () => void;
}

/** Bento records only the cost a CLI prints, so missing figures get a note. */
function CardSpend({ runs }: { runs: AgentRun[] }) {
  const finished = runs.filter(isSpendRun);
  if (finished.length === 0) return null;
  const measured = finished.filter((r) => r.costUsd !== null && r.costUsd !== undefined);
  const total = measured.reduce((sum, r) => sum + Number(r.costUsd), 0);
  const silent = finished.length - measured.length;

  return (
    <p className="muted">
      {measured.length > 0 ? `$${total.toFixed(2)}` : "Cost not reported."}
      {measured.length > 0 && silent > 0 && ". May be higher because some agents don't report cost."}
    </p>
  );
}

const TERMINAL_RUN = new Set(["succeeded", "failed", "cancelled"]);

/** How many artifacts the drawer shows before asking, about a stage's worth. */
const ARTIFACT_PREVIEW = 6;


export function FeatureDrawer({
  client,
  feature,
  chatHost,
  initialTab = "overview",
  stages,
  profiles,
  runsVersion,
  onClose,
  onChanged,
  onDeleting,
  onDeleted,
  onSelectFeature,
  onEvent,
  onOpenRepositories,
}: DrawerProps) {
  const toast = useToast();
  const beta = useBetaTesters();
  const [runs, setRuns] = useState<AgentRun[]>([]);
  const [dialog, setDialog] = useState<"none" | "rollback" | "reject" | "delete">("none");
  const [gate, setGate] = useState<GateState | null>(null);
  const [history, setHistory] = useState<FeatureEvent[]>([]);
  const [changes, setChanges] = useState<FeatureChanges | null>(null);
  const [artifacts, setArtifacts] = useState<RunArtifact[]>([]);
  const [openArtifact, setOpenArtifact] = useState<RunArtifact | null>(null);
  const [busy, setBusy] = useState(false);
  const [publishNotes, setPublishNotes] = useState<{ text: string; failed?: boolean }[]>([]);
  const [publishing, setPublishing] = useState(false);
  /** A ref, so a second click cannot publish twice before the re-render. */
  const publishingRef = useRef(false);
  const [pullRequests, setPullRequests] = useState<FeaturePullRequest[]>([]);
  /** Every pull request the card has opened, newest first, live and landed. */
  const [pullRequestHistory, setPullRequestHistory] = useState<FeaturePullRequestRecord[]>([]);
  const [pullRequestStates, setPullRequestStates] = useState<FeaturePullRequestStatus[]>([]);
  /**
   * Every linked repository in the project. Null until a list is read: an
   * empty array is a project with no checkout, and a failed read must not
   * look like one.
   */
  const [projectRepos, setProjectRepos] = useState<Repository[] | null>(null);
  /** Fetched after the card's detail. Only "conflicted" shows. */
  const [mergeStates, setMergeStates] = useState<FeatureMergeStatus[]>([]);
  /** Fetched with merge state. Only "failed" shows. */
  const [checkStates, setCheckStates] = useState<FeatureCheckStatus[]>([]);
  const [loadFailed, setLoadFailed] = useState(false);
  const [group, setGroup] = useState<RelatedGroup | null>(null);
  const [showRelated, setShowRelated] = useState(false);
  /** Which card's detail has arrived; the delete confirmation needs it. */
  const [loadedId, setLoadedId] = useState<string | null>(null);
  const [showAllArtifacts, setShowAllArtifacts] = useState(false);
  const [descriptionOpen, setDescriptionOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<string>(initialTab);
  const [canPublish, setCanPublish] = useState<boolean | null>(null);
  const panel = useDismissable<HTMLElement>(onClose, "[data-feature], .board-controls, .review-chat");
  const activeDrawerTab = chatHost && drawerTab === "activity" ? "overview" : drawerTab;
  const showConversation = () => {
    if (chatHost) chatHost.focus({ preventScroll: true });
    else setDrawerTab("activity");
  };

  const stage = stages.find((s) => s.id === feature.currentStageId);
  const latestRun = runs[0];
  const latestAgent = profiles.find((p) => p.id === latestRun?.agentProfileId);
  /** Fetched detail has not landed, so "nothing happened" would be a guess. */
  const detailsPending = loadedId !== feature.id && !loadFailed;
  const showSendBackNotice =
    !detailsPending &&
    needsSendBackPrompt({
      status: feature.status,
      currentStageId: feature.currentStageId,
      history,
      runs,
    });

  useEffect(() => {
    setRuns([]);
    setGate(null);
    setHistory([]);
    setChanges(null);
    setArtifacts([]);
    setPullRequests([]);
    setProjectRepos(null);
    setMergeStates([]);
    setCheckStates([]);
    setLoadedId(null);
    setLoadFailed(false);
    setPublishNotes([]);
    setDescriptionOpen(false);
    setDrawerTab(initialTab);
    setGroup(null);
    setShowRelated(false);
  }, [feature.id]);

  /** Its own request, so it cannot fail the detail load. Beta only. */
  useEffect(() => {
    if (!beta) return;
    let cancelled = false;
    void client
      .relatedFeatures(feature.id)
      .then((result) => {
        if (!cancelled) setGroup(result);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, beta, feature.id, runsVersion]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const [detail, gateState, events, committed, github, produced, repos] = await Promise.all([
          client.getFeature(feature.id),
          client.getGate(feature.id),
          client.getHistory(feature.id),
          client.getChanges(feature.id).catch(() => null),
          client.githubStatus().catch(() => null),
          client.listArtifacts(feature.id).catch(() => []),
          // Null, not an empty list: a failed read must not block starting
          // work.
          client.listRepositories(feature.projectId).then(
            (rows) => rows,
            () => null,
          ),
        ]);
        if (cancelled) return;
        setRuns(detail.runs);
        setPullRequests(detail.pullRequests ?? []);
        setPullRequestHistory(detail.pullRequestHistory ?? []);
        setProjectRepos(repos);
        setGate(gateState);
        setHistory(events);
        setChanges(committed);
        setArtifacts(produced);
        setCanPublish(github ? github.canPublish : null);
        setLoadedId(feature.id);
        setLoadFailed(false);
      } catch {
        // Say the load failed rather than render empty sections.
        if (!cancelled) setLoadFailed(true);
      }
    })();
    return () => {
      cancelled = true;
    };
    // runsVersion: a run starting or finishing anywhere must surface here, or
    // Stop is offered for a run that is over.
  }, [client, feature.id, feature.status, feature.currentStageId, runsVersion]);

  /**
   * Merge state is fetched once the pull requests are known and again when a
   * run settles, not on every runsVersion tick (a GitHub round trip per pull
   * request). Cleared first, so a failed refetch does not leave old conflict
   * chips.
   */
  const hasPullRequests = pullRequests.length > 0;
  const latestSettledRunId = latestRun && TERMINAL_RUN.has(latestRun.status) ? latestRun.id : null;
  useEffect(() => {
    if (!hasPullRequests) return;
    let cancelled = false;
    setMergeStates([]);
    void client
      .getMergeStatus(feature.id)
      .then((states) => {
        if (!cancelled) setMergeStates(states);
      })
      // Failure means "unknown", which shows nothing rather than lying.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, feature.id, hasPullRequests, latestSettledRunId]);

  useEffect(() => {
    if (!hasPullRequests) return;
    let cancelled = false;
    setCheckStates([]);
    void client
      .getCheckStatus(feature.id)
      .then((states) => {
        if (!cancelled) setCheckStates(states);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, feature.id, hasPullRequests, latestSettledRunId]);

  /** Keyed on the history: a merged card has no live pull request. */
  const historyCount = pullRequestHistory.length;
  useEffect(() => {
    if (historyCount === 0) return;
    let cancelled = false;
    setPullRequestStates([]);
    void client
      .getPullRequestStatus(feature.id)
      .then((states) => {
        if (!cancelled) setPullRequestStates(states);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [client, feature.id, historyCount, latestSettledRunId]);


  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      onChanged();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function publishNow() {
    // The ref, not state, keeps a second click from publishing twice before
    // the re-render.
    if (publishingRef.current) return;
    publishingRef.current = true;
    try {
      setBusy(true);
      setPublishing(true);
      setPublishNotes([]);
      // Publishing wakes the sandbox, pushes and opens the pull request,
      // which can take a minute.
      toast.note("Creating the pull request. It will show up here shortly.");
      const { published, failures, rebaseRun } = await client.publishFeature(feature.id);
      if (rebaseRun) {
        toast.note(
          "The branch is behind the base branch. A rebase run was started; the pull request will be created when it finishes.",
        );
      } else if (published.some((pr) => pr.draft)) {
        toast.note(
          "Opened draft pull requests for repositories that could not be rebased automatically. They may have merge conflicts until rebased.",
        );
      }
      // Successes appear as rows in the Pull requests section. Only failures,
      // or nothing happening, are said in words.
      setPublishNotes(
        failures.length > 0
          ? failures.map((f) => ({ text: `Could not publish ${f.name}: ${f.reason}`, failed: true }))
          : published.length > 0
            ? []
            : [{ text: "Nothing to publish: the branch has no commits beyond the base branch." }],
      );
      // Merge rather than replace: a repository with no new commits is not in
      // this answer, and its pull request is still open.
      if (published.length > 0) {
        setPullRequests((current) => {
          const fresh = new Map(
            published.map((pr) => [pr.url, { name: pr.name, number: pr.prNumber, url: pr.url }]),
          );
          return [...current.filter((pr) => !fresh.has(pr.url)), ...fresh.values()];
        });
      }
      onChanged();
    } catch (err) {
      toast.fail(err);
    } finally {
      publishingRef.current = false;
      setBusy(false);
      setPublishing(false);
    }
  }

  /**
   * Starts the stage agent on the merge conflicts GitHub reported. The run
   * rebases in the card's sandbox and the server force pushes with a lease,
   * so the agent holds no credential.
   */
  async function resolveConflictsNow() {
    setBusy(true);
    try {
      await client.resolveConflicts(feature.id);
      toast.note("Fixing conflicts. The stage agent rebases the branch, and the pull request updates when it finishes.");
      onChanged();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  async function fixCiTestsNow() {
    setBusy(true);
    try {
      await client.fixCiTests(feature.id);
      toast.note("Fixing CI. The stage agent will commit fixes, and the pull request updates when it finishes.");
      onChanged();
    } catch (err) {
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  /** Not through `act`: outcomes differ by status. Never optimistic. */
  async function deleteCard() {
    setBusy(true);
    onDeleting(feature.id);
    try {
      await client.deleteFeature(feature.id);
      toast.note(`Deleted “${clipTitle(feature.title)}”.`);
      onDeleted(feature.id);
    } catch (err) {
      // 404: deleted in another tab, or never this tenant's. One sentence for
      // both, so nothing says which ids exist.
      if (err instanceof ApiError && err.status === 404) {
        toast.fail("That card was already deleted.");
        onDeleted(feature.id);
        return;
      }
      // The card stays, so the deleting claim is cleared.
      onDeleting(null);
      toast.fail(err);
    } finally {
      setBusy(false);
    }
  }

  // Artifacts come newest first; a path captured by several runs shows once,
  // as its latest capture.
  const visibleArtifacts = artifacts.filter(
    (artifact, index) => artifacts.findIndex((other) => other.path === artifact.path) === index,
  );
  const listedArtifacts = showAllArtifacts ? visibleArtifacts : visibleArtifacts.slice(0, ARTIFACT_PREVIEW);
  // Paths the Artifacts section covers, so Changes does not show the same
  // write-up again as raw text.
  const capturedPaths = new Set(artifacts.map((artifact) => artifact.path));

  const stageAgent = profiles.find((p) => p.id === stage?.defaultAgentProfileId);
  /** A done card keeps its stage, so status picks the action set. */
  const finished = feature.status === "done" || feature.status === "cancelled";
  /** True only when the list was read and is empty. */
  const noRepositories = repositoriesMissing(projectRepos, loadFailed);
  const knownRepos = projectRepos ?? [];
  // Approving mid-run would advance the card out from under the working
  // agent.
  const runActive = !!latestRun && !TERMINAL_RUN.has(latestRun.status);
  const stageRun = latestRun?.stageId === feature.currentStageId ? latestRun : undefined;
  const needsRecovery = beta && !!stageRun && (stageRun.status === "failed" || stageRun.status === "cancelled");
  const nextStageName = stages[stages.findIndex((s) => s.id === feature.currentStageId) + 1]?.name ?? "Completed";
  const displayedAgent = runActive ? latestAgent : stageAgent;
  /** Only a conflict shows; "unknown" and "clean" stay silent. */
  const pullRequestByName = new Map(pullRequests.map((pr) => [pr.name, pr]));
  const mergeStateByUrl = new Map(mergeStates.map((state) => [state.url, state]));
  const checkStateByUrl = new Map(checkStates.map((state) => [state.url, state]));
  const pullRequestStateByUrl = new Map(pullRequestStates.map((state) => [state.url, state.state]));
  const earlierPullRequests = pullRequestHistory.filter((pr) => !pr.current);
  const conflictedUrls = new Set(
    mergeStates.filter((s) => s.state === "conflicted").map((s) => s.url),
  );
  const failedCheckUrls = new Set(
    checkStates.filter((s) => s.state === "failed").map((s) => s.url),
  );
  const hasConflicts = conflictedUrls.size > 0;
  const hasFailedChecks = failedCheckUrls.size > 0;
  /**
   * Every card offers Create PR and a row per repository, whatever its stage.
   * Live pull requests are on those rows, so only the branches the card has
   * left are listed below.
   */
  const listedPullRequests = earlierPullRequests;
  const publishDisabled = busy || runActive || canPublish === false || !feature.branchName;
  const publishDisabledReason = !feature.branchName
    ? "Run an agent on this card first."
    : canPublish === false
      ? "Needs a GitHub connection. Save a GitHub token under Settings, GitHub."
      : runActive
        ? "An agent is working this card. Publish when it finishes."
        : undefined;
  const createPrAction = (
    <button
      className="btn"
      disabled={publishDisabled || noRepositories}
      title={noRepositories ? REPOSITORY_SETUP_MESSAGE : publishDisabledReason}
      onClick={() => void publishNow()}
    >
      {publishing ? "Creating..." : "Create PR"}
    </button>
  );
  const resolveDisabled = busy || runActive;
  const resolveDisabledReason = runActive
    ? "An agent is working this card. Fix conflicts when it finishes."
    : undefined;
  const fixCiDisabled = busy || runActive;
  const fixCiDisabledReason = runActive
    ? "An agent is working this card. Fix CI tests when it finishes."
    : undefined;
  const orphanPullRequests = pullRequests.filter(
    (pr) => !knownRepos.some((repo) => repo.name === pr.name),
  );

  function renderPullRequestRow(
    repo: Repository | { id: string; name: string; repoUrl: string | null },
    pr?: FeaturePullRequest,
    options: { branch?: string; live?: boolean } = {},
  ) {
    const live = options.live !== false;
    const conflicted = live && pr ? mergeStateByUrl.get(pr.url)?.state === "conflicted" : false;
    const ciFailed = live && pr ? checkStateByUrl.get(pr.url)?.state === "failed" : false;
    const state = pr ? pullRequestStateByUrl.get(pr.url) : undefined;
    /** A live row shows its state only when not open. */
    const showState = state && state !== "unknown" && (!live || state !== "open");
    const rowPublishDisabled = publishDisabled || !repo.repoUrl;
    const rowPublishReason = !feature.branchName
      ? "Run an agent on this card first."
      : !repo.repoUrl
        ? "This repository has no GitHub remote configured."
        : publishDisabledReason;
    return (
      <div key={pr ? `${repo.id}:${pr.url}` : repo.id} className="pr-row">
        <span className="pr-repo">{repo.name}</span>
        {options.branch && <span className="pr-branch">{options.branch}</span>}
        <span className="pr-flags">
          {conflicted && (
            <span className="chip" data-status="conflict">
              Merge conflict
            </span>
          )}
          {ciFailed && (
            <span className="chip" data-status="ci-failed">
              CI failing
            </span>
          )}
          {showState && (
            <span className="chip" data-status={`pr-${state}`}>
              {state === "merged" ? "Merged" : state === "open" ? "Open" : "Closed"}
            </span>
          )}
        </span>
        <span className="pr-row-actions">
          {!pr && live && (
            <button
              type="button"
              className="btn btn-ghost pr-row-btn"
              disabled={rowPublishDisabled}
              title={rowPublishReason}
              onClick={() => void publishNow()}
            >
              {publishing ? "Creating..." : "Create PR"}
            </button>
          )}
          {conflicted && !finished && (
            <button
              type="button"
              className="btn btn-ghost pr-row-btn"
              disabled={resolveDisabled}
              title={
                resolveDisabledReason ??
                "The stage agent rebases the branch onto the latest base branch and resolves the conflicts."
              }
              onClick={() => void resolveConflictsNow()}
            >
              Fix conflicts
            </button>
          )}
          {ciFailed && !finished && (
            <button
              type="button"
              className="btn btn-ghost pr-row-btn"
              disabled={fixCiDisabled}
              title={
                fixCiDisabledReason ??
                "The stage agent fixes the failing CI checks and commits the result."
              }
              onClick={() => void fixCiTestsNow()}
            >
              Fix CI tests
            </button>
          )}
        </span>
        {pr ? (
          <a
            className="pr-open"
            href={pr.url}
            target="_blank"
            rel="noreferrer"
            title={`Open pull request #${pr.number} in ${repo.name} on GitHub`}
          >
            #{pr.number} <ExternalMark />
          </a>
        ) : (
          <span className="pr-open" />
        )}
      </div>
    );
  }
  /** Only the parent counts parts: a child's group lists its siblings. */
  const ownChildren = group && group.parent.id === feature.id ? group.children : [];
  const partOf = group?.partOf ?? (group && group.parent.id !== feature.id ? group.parent : null);
  const deleteBlocked = runActive
    ? "An agent is working this card. Stop it or wait for it to finish."
    : ownChildren.length > 0
      ? // The same sentence the server answers with. A button whose
        // tooltip and the refusal behind it disagree reads as two rules.
        parentDeleteRefusal(ownChildren.length)
      : loadFailed
        ? "Reopen the card first. This cannot be done while its details are missing."
        : null;
  const deleteReasonId = useId();
  const descriptionId = useId();
  /** From the board's card row, so it survives a failed detail load. */
  const description = descriptionText(feature.description);
  const descriptionClamps = needsClamp(description);

  return (
    <Tabs.Root value={activeDrawerTab} onValueChange={setDrawerTab} asChild>
    <aside
      className={`drawer feature-drawer${activeDrawerTab === "activity" ? " sheet-chat" : ""}`}
      role="dialog"
      aria-label={feature.title}
      ref={panel}
    >
      <header className="drawer-head">
        <div className="feature-topline">
          <span className="chip" data-status={runActive ? "active" : feature.status}>
            {runActive ? latestRun?.status === "queued" ? "Waiting to start" : latestRun?.status === "starting" ? "Starting agent" : "Agent working" : !finished && latestRun?.status === "failed" && isSandboxCapacityError(latestRun.error) ? "Waiting for capacity" : statusWords(feature.status)}
          </span>
          <button className="btn btn-ghost feature-close" onClick={onClose} aria-label="Close" title="Close (Esc)">
            <span aria-hidden="true">×</span>
          </button>
        </div>
        <h2 className="drawer-title">{feature.title}</h2>
        {feature.branchName && (
          <div className="feature-branch">
            <span className="meta-label">Branch</span>
            <code title={feature.branchName}>{feature.branchName}</code>
          </div>
        )}
        <div className="feature-stage">
          <div className="feature-stage-heading">
            <span>{finished ? "Finished" : stage?.name ?? (isSessionCard(feature) ? "No stage" : "Backlog")}</span>
            <span className="feature-stage-position">
              {stage && !finished
                ? `Stage ${stages.indexOf(stage) + 1} of ${stages.length}`
                : finished
                  ? "End of pipeline"
                  : isSessionCard(feature)
                    ? "Outside the pipeline"
                    : "Before the first stage"}
            </span>
          </div>
          <ol className="feature-progress" aria-label="Pipeline position">
            {[{ id: "backlog", name: "Backlog" }, ...stages, { id: "completed", name: "Completed" }].map((step) => {
              const current = finished ? step.id === "completed" : step.id === (feature.currentStageId ?? "backlog");
              return (
                <li key={step.id} title={step.name} aria-current={current ? "step" : undefined}>
                  <span className="visually-hidden">{step.name}</span>
                </li>
              );
            })}
          </ol>
          <div className="feature-agent">
            {detailsPending ? <Skeleton height={14} width="11rem" /> : displayedAgent ? (
              <>
                <ProviderMark cli={displayedAgent.cli} model={displayedAgent.model} decorative />
                <span>{displayedAgent.name}</span>
              </>
            ) : <span>{finished ? "Work finished" : stage ? "No agent assigned" : "Assign agents in Pipeline"}</span>}
            {stage && !finished && <span className="feature-gate-mode">{stage.gateType === "manual" ? "Manual approval" : "Automatic advancement"}</span>}
          </div>
        </div>
      </header>
      <Tabs.List className="feature-tabs" aria-label="Feature details">
        <Tabs.Trigger value="overview">Overview</Tabs.Trigger>
        <Tabs.Trigger value="changes">Changes</Tabs.Trigger>
        {!chatHost && <Tabs.Trigger value="activity">Chat{runActive && <span className="dot" data-state="running" />}</Tabs.Trigger>}
        <Tabs.Trigger value="history">History</Tabs.Trigger>
      </Tabs.List>
      <div className="drawer-body feature-drawer-body">
        {loadFailed && (
          <p className="error" role="alert">
            Could not load this card's details. Check the connection and reopen the card.
          </p>
        )}
        {showSendBackNotice && (
          <p className="card-notice" role="status">
            {SEND_BACK_NOTICE}
          </p>
        )}
        <Tabs.Content value="overview" forceMount hidden={activeDrawerTab !== "overview"} className="feature-pane">
        <section className="section feature-next-step">
          {noRepositories && !finished && (
            <div className="setup-prompt setup-prompt-inline" role="status">
              <span>{REPOSITORY_SETUP_MESSAGE}</span>
              {onOpenRepositories && (
                <button className="btn btn-primary" type="button" onClick={onOpenRepositories}>
                  {REPOSITORY_SETUP_ACTION}
                </button>
              )}
            </div>
          )}
          <div className="feature-section-heading">
            <h3>{beta && !finished ? runActive ? "Work in progress" : "Your next step" : "Next step"}</h3>
            {!finished && !runActive && <span>{stage ? `Next: ${stages[stages.indexOf(stage) + 1]?.name ?? "Completed"}` : "Begin implementation"}</span>}
          </div>
          {beta && feature.currentStageId && !finished && <ReviewHandoff
            run={stageRun}
            agentName={latestAgent?.name}
            changes={changes}
            gate={gate}
            artifacts={visibleArtifacts}
            pending={detailsPending}
            failed={loadFailed}
            onChanges={() => setDrawerTab("changes")}
            onChat={showConversation}
            onArtifact={setOpenArtifact}
          />}
          {runActive && (
            <button className="feature-activity-link" onClick={showConversation}>
              Follow the agent's progress
            </button>
          )}
          {/* A card in the backlog is in no stage, and the server refuses
              approve, reject and re-check there, so only starting the pipeline
              is offered. */}
          {finished && (
            <p className="muted">
              This card is finished. Reopen it to change something; it comes back to where it left off.
            </p>
          )}
          <div className="action-grid">
            {finished ? (
              <>
                <button className="btn" disabled={busy} onClick={() => act(() => client.moveFeatureBack(feature.id))}>
                  Reopen
                </button>
                {createPrAction}
              </>
            ) : feature.currentStageId ? (
              <>
                <button
                  className={beta && (needsRecovery || runActive) ? "btn" : "btn btn-primary"}
                  disabled={busy || runActive || detailsPending || loadFailed || noRepositories}
                  title={
                    noRepositories
                      ? REPOSITORY_SETUP_MESSAGE
                      : runActive
                        ? "An agent is working this card. Stop it or wait for it to finish."
                        : undefined
                  }
                  onClick={() => act(async () => {
                    const result = await client.approveFeature(feature.id);
                    if (beta) {
                      const destination = stages.find((s) => s.id === result.feature.currentStageId)?.name;
                      toast.note(result.feature.status === "done" ? "Card completed." : result.feature.currentStageId !== feature.currentStageId && destination ? `Moved to ${destination}.` : "Approval recorded.");
                    }
                  })}
                >
                  {beta ? `Approve → ${nextStageName}` : "Approve and advance"}
                </button>
                <button className="btn" disabled={busy} onClick={() => setDialog("reject")}>
                  Reject
                </button>
                {createPrAction}
              </>
            ) : (
              <>
                <button
                  className="btn btn-primary"
                  disabled={busy || noRepositories}
                  title={noRepositories ? REPOSITORY_SETUP_MESSAGE : undefined}
                  onClick={() => act(() => client.advanceFeature(feature.id))}
                >
                  Start pipeline
                </button>
                {createPrAction}
              </>
            )}
          </div>
          {publishNotes.map((note, i) => (
            <p key={i} className={note.failed ? "warn" : "muted"}>
              {note.text}
            </p>
          ))}
          {needsRecovery && stageAgent && !finished && !noRepositories && !isSandboxCapacityError(latestRun?.error) && <button className="btn btn-primary recovery-action" disabled={busy || detailsPending || loadFailed} onClick={() => act(() => client.startRun({ featureId: feature.id, agentProfileId: stageAgent.id }))}>Try again with {stageAgent.name}</button>}
          {needsRecovery && !stageAgent && !finished && <button className="btn btn-primary recovery-action" onClick={showConversation}>Review the last run</button>}
          {/* Why the last run failed, boxed above the actions. */}
          {latestRun?.status === "failed" && latestRun.error && !finished && (isSandboxCapacityError(latestRun.error) ? (
            <CapacityNotice busy={busy || detailsPending || loadFailed} onRetry={stageAgent && !noRepositories ? () => void act(async () => {
              const run = await client.startRun({ featureId: feature.id, agentProfileId: stageAgent.id });
              // The API accepted this run, so show it as queued without
              // waiting for a worker's first event.
              setRuns((current) => [run, ...current.filter((item) => item.id !== run.id)]);
            }) : undefined} />
          ) : (
            <p className="error error-box">
              {linkifiedError(
                withProviderOutageAdvice(latestRun.error, {
                  cli: latestAgent?.cli,
                  model: latestAgent?.model,
                }),
              )}
            </p>
          ))}
          <CardSpend runs={runs} />

          <details className="feature-more-actions">
            <summary>More actions</summary>
            <div className="action-grid">
              {!finished && feature.currentStageId && (
                <>
                  {stage?.gateType !== "manual" && (
                    <button className="btn" disabled={busy} onClick={() => act(() => client.recheckGate(feature.id))}>
                      Re-check requirements
                    </button>
                  )}
                  <button className="btn" disabled={busy} onClick={() => act(() => client.moveFeatureBack(feature.id))}>
                    Send back a stage
                  </button>
                </>
              )}
              {!finished && (
                <button className="btn" disabled={busy} onClick={() => act(() => client.finishFeature(feature.id))}>
                  Mark completed
                </button>
              )}
              {stageAgent && feature.currentStageId && !finished && (
                <button
                  className="btn"
                  disabled={busy || runActive || noRepositories}
                  title={noRepositories ? REPOSITORY_SETUP_MESSAGE : `${stageAgent.cli} ${stageAgent.model}`}
                  onClick={() => act(() => client.startRun({ featureId: feature.id, agentProfileId: stageAgent.id }))}
                >
                  Run {stageAgent.name}
                </button>
              )}
              {latestRun?.checkpointId && !finished && (
                <button className="btn" disabled={busy} onClick={() => setDialog("rollback")}>
                  Undo this run
                </button>
              )}
            </div>
            <div className="danger-row">
              <button
                className="btn btn-ghost btn-danger-quiet"
                disabled={busy || loadedId !== feature.id || deleteBlocked !== null}
                {...(deleteBlocked ? { title: deleteBlocked, "aria-describedby": deleteReasonId } : {})}
                onClick={() => setDialog("delete")}
              >
                Delete card
              </button>
              {deleteBlocked && <span id={deleteReasonId} className="visually-hidden">{deleteBlocked}</span>}
            </div>
          </details>


          {dialog === "reject" && (
            <PromptDialog
              title="Reject this card"
              description="It goes back a stage, to the backlog from the first, so the work can be redone."
              label="Reason (optional)"
              placeholder="The API shape does not match the design"
              submitLabel="Reject and send back"
              allowEmpty
              onClose={() => setDialog("none")}
              onSubmit={(reason) => act(() => client.rejectFeature(feature.id, reason || undefined))}
            />
          )}
          {dialog === "rollback" && latestRun && (
            <ConfirmDialog
              title="Undo this run?"
              description="The sandbox goes back to how it was before the agent started. Anything it wrote since is lost."
              confirmLabel="Undo the run"
              destructive
              onClose={() => setDialog("none")}
              onConfirm={() => act(() => client.rollbackRun(latestRun.id))}
            />
          )}
          {dialog === "delete" && (
            <ConfirmDialog
              title={`Delete “${clipTitle(feature.title)}”?`}
              description={deleteConsequences(feature, runs, pullRequests)}
              confirmLabel="Delete this card"
              destructive
              onClose={() => setDialog("none")}
              onConfirm={deleteCard}
            />
          )}
        </section>

        {/* The original brief, from the card row. Plain text always: agents
            and integrations write here, and React's escaping is the only
            sanitization. */}
        {hasDescription(description) && (
          <section className="section">
            <span className="label">Description</span>
            <p
              id={descriptionId}
              className={descriptionClamps && !descriptionOpen ? "card-description clamped" : "card-description"}
            >
              {description}
            </p>
            {descriptionClamps && (
              <button
                className="btn btn-ghost"
                aria-expanded={descriptionOpen}
                aria-controls={descriptionId}
                onClick={() => setDescriptionOpen((on) => !on)}
              >
                {descriptionOpen ? "Show less" : "Show more"}
              </button>
            )}
          </section>
        )}



        {/* A split card shows its parts; a part shows the card it came from.
            Both open the same related view. */}
        {group && (
          <section className="section">
            <span className="label">{ownChildren.length > 0 ? "Parts" : "Part of"}</span>
            {ownChildren.length > 0 && (
              <>
                <p className="muted">
                  This card was split into {ownChildren.length === 1 ? "1 part" : `${ownChildren.length} parts`}. Each
                  part is an ordinary card with its own branch and its own agent.
                </p>
                {ownChildren.map((child) => (
                  <button
                    key={child.id}
                    className="related-row"
                    onClick={() => onSelectFeature(child.id)}
                    title={`Open “${child.title}”`}
                  >
                    <span className="related-row-title">{child.title}</span>
                    <span className="chip" data-status={child.status}>
                      {statusWords(child.status)}
                    </span>
                    <span className="related-row-stage">{child.stageName ?? "Backlog"}</span>
                  </button>
                ))}
              </>
            )}
            {partOf && (
              <>
                {ownChildren.length > 0 && <span className="label">Part of</span>}
                <button
                  className="related-row"
                  onClick={() => onSelectFeature(partOf.id)}
                  title={`Open “${partOf.title}”`}
                >
                  <span className="related-row-title">{partOf.title}</span>
                  <span className="chip" data-status={partOf.status}>
                    {statusWords(partOf.status)}
                  </span>
                  <span className="related-row-stage">{partOf.stageName ?? "Backlog"}</span>
                </button>
              </>
            )}
            <button className="btn btn-ghost" onClick={() => setShowRelated(true)}>
              Show related cards
            </button>
          </section>
        )}

        {/* Always rendered while the card is in a stage, so a manual stage
            explains itself. */}
        {feature.currentStageId && !finished && (
          <section className="section">
            <span className="label">Requirements</span>
            {detailsPending ? (
              <div className="skeleton-stack">
                <div className="gate-check" aria-hidden="true">
                  <span className="gate-check-text skeleton-lines">
                    <Skeleton height={13} width="62%" />
                    <Skeleton height={11} width="84%" />
                  </span>
                </div>
                <div className="gate-check" aria-hidden="true">
                  <span className="gate-check-text skeleton-lines">
                    <Skeleton height={13} width="54%" />
                    <Skeleton height={11} width="70%" />
                  </span>
                </div>
              </div>
            ) : gate && gate.checks.length > 0 ? (
              gate.checks.map((check, i) => (
                <div key={check.id} className="gate-check">
                  <span className="gate-check-mark">
                    {check.status === "passed" ? (
                      /*
                       * Keyed on the status so the check draws when a
                       * requirement passes, not on every re-render. Staggered
                       * down the list.
                       */
                      <GateTick key={`${check.id}-passed`} index={i} />
                    ) : (
                      <span className="dot" data-state={check.status === "failed" ? "failed" : "gated"} />
                    )}
                  </span>
                  <span className="gate-check-text">
                    <span className="gate-check-name">{criterionName(check.criterion.type)}</span>
                    <br />
                    {check.detail?.message ?? "Not evaluated yet"}
                  </span>
                </div>
              ))
            ) : stage?.gateType === "manual" ? (
              <p className="muted">
                You decide on this card: Approve moves it on, Reject sends it back. There are no
                automatic requirements.
              </p>
            ) : (
              <p className="muted">
                Nothing has been evaluated yet. The requirements are checked when a run finishes, or
                when you press Re-check requirements.
              </p>
            )}
          </section>
        )}

        </Tabs.Content>
        <Tabs.Content value="changes" forceMount hidden={activeDrawerTab !== "changes"} className="feature-pane">
        <section className="section">
          <span className="label">Pull requests</span>
          {hasConflicts && !finished && (
            <p className="warn">
              GitHub cannot merge {conflictedUrls.size === 1 ? "this card's pull request" : "some of this card's pull requests"}:
              the base branch has moved and the changes collide. Use Fix conflicts on the row below.
            </p>
          )}
          {hasFailedChecks && !finished && (
            <p className="warn">
              {failedCheckUrls.size === 1
                ? "CI checks are failing on this card's pull request."
                : "CI checks are failing on some of this card's pull requests."}{" "}
              Use Fix CI tests on the row below.
            </p>
          )}
          {detailsPending ? (
            <div className="skeleton-stack">
              <Skeleton height={36} />
              <Skeleton height={36} />
            </div>
          ) : noRepositories ? (
            <p className="muted">{REPOSITORY_SETUP_MESSAGE}</p>
          ) : (
            <div className="pr-list">
              {knownRepos.map((repo) => renderPullRequestRow(repo, pullRequestByName.get(repo.name)))}
              {orphanPullRequests.map((pr) =>
                renderPullRequestRow({ id: pr.url, name: pr.name, repoUrl: pr.url }, pr),
              )}
              {/* The branches this card already merged, in the same table,
                  told apart by branch. */}
              {listedPullRequests.map((pr) =>
                renderPullRequestRow({ id: pr.url, name: pr.name, repoUrl: pr.url }, pr, {
                  // Named only when it is not the branch the card is on.
                  ...(pr.current ? {} : { branch: pr.branch }),
                  live: false,
                }),
              )}
            </div>
          )}
          {publishNotes.map((note, i) => (
            <p key={i} className={note.failed ? "warn" : "muted"}>
              {note.text}
            </p>
          ))}
        </section>

        {/* What each stage produced for people, one row per file, newest
            capture of each. */}
        {visibleArtifacts.length > 0 && (
          <section className="section">
            <span className="label">Artifacts</span>
            <div className="artifact-list">
              {listedArtifacts.map((artifact) => (
                <button
                  key={artifact.id}
                  className="artifact-row"
                  onClick={() => {
                    setOpenArtifact(artifact);
                    captureArtifactOpened({
                      source: "card_panel",
                      project_id: feature.projectId,
                      feature_id: feature.id,
                      artifact_id: artifact.id,
                      kind: artifact.kind,
                    });
                  }}
                >
                  <span className="chip">{artifactKindWords(artifact.kind)}</span>
                  <span className="artifact-name" title={artifact.path}>
                    {artifactBaseName(artifact.path)}
                  </span>
                  <span className="artifact-when">{artifact.stageName}</span>
                </button>
              ))}
            </div>
            {visibleArtifacts.length > ARTIFACT_PREVIEW && (
              <button className="btn btn-ghost" onClick={() => setShowAllArtifacts((on) => !on)}>
                {showAllArtifacts ? "Show less" : `Show all ${visibleArtifacts.length}`}
              </button>
            )}
          </section>
        )}
        {openArtifact && (
          <Suspense fallback={null}>
            <ArtifactViewer client={client} artifact={openArtifact} onClose={() => setOpenArtifact(null)} />
          </Suspense>
        )}
        {showRelated && (
          <Suspense fallback={null}>
            <RelatedCardsDialog
              client={client}
              featureId={feature.id}
              onClose={() => setShowRelated(false)}
              onSelect={onSelectFeature}
            />
          </Suspense>
        )}

        {/* The stage write-ups and the code change, read from the feature branch. */}
        <section className="section">
          <span className="label session-label">
            <span>Changes</span>
            {changes && changes.repositories.some((r) => r.diff.trim().length > 0) && (
              <a className="session-expand" href={`/session/${feature.id}`} target="_blank" rel="noreferrer">
                Review changes ↗
              </a>
            )}
          </span>
          {!detailsPending && (!changes || changes.repositories.length === 0) ? (
            <p className="muted">Nothing committed yet. Changes and stage write-ups appear once an agent commits.</p>
          ) : detailsPending ? (
            <div className="skeleton-stack">
              <Skeleton height={12} width="88%" />
              <Skeleton height={12} width="64%" />
              <Skeleton height={72} />
            </div>
          ) : (
            (changes?.repositories ?? []).map((repo) => (
              <div key={repo.name} className="repo-changes">
                <p className="repo-changes-head">
                  <span className="gate-check-name">{repo.name}</span>{" "}
                  <span className="diff-add">+{repo.files.reduce((n, f) => n + f.additions, 0)}</span>{" "}
                  <span className="diff-del">-{repo.files.reduce((n, f) => n + f.deletions, 0)}</span>{" "}
                  <span className="muted">
                    in {repo.files.length} file{repo.files.length === 1 ? "" : "s"}
                  </span>
                </p>
                {/* Only write-ups the Artifacts section does not already
                    render. Cards worked before capture existed have no
                    artifact rows, so theirs show here from git. */}
                {repo.artifacts
                  .filter(
                    (artifact) =>
                      !capturedPaths.has(artifact.path) && !capturedPaths.has(`${repo.name}/${artifact.path}`),
                  )
                  .map((artifact) => (
                    <details key={artifact.path} className="changes-block">
                      <summary>{artifact.path.replace(/^docs\/bento\//, "")} (write-up)</summary>
                      <pre className="artifact">{artifact.content}</pre>
                    </details>
                  ))}
                <details className="changes-block">
                  <summary>
                    Code changes
                    {repo.truncated ? " (truncated; the branch has the rest)" : ""}
                  </summary>
                  <ul className="changed-files">
                    {repo.files.map((f) => (
                      <li key={f.path}>
                        <span className="diff-add">+{f.additions}</span> <span className="diff-del">-{f.deletions}</span>{" "}
                        {f.path}
                      </li>
                    ))}
                  </ul>
                  <DiffView diff={repo.diff} />
                </details>
              </div>
            ))
          )}
        </section>

        </Tabs.Content>
        <Tabs.Content value="activity" forceMount hidden={activeDrawerTab !== "activity"} className="feature-pane feature-pane-conversation">
        <ConversationPlacement target={chatHost}>
        {detailsPending ? (
          <ChatSkeleton tall />
        ) : (
          <AgentSession
            client={client}
            featureId={feature.id}
            runs={runs}
            profiles={profiles}
            // A session's runs name the first stage only as bookkeeping, so
            // its picker names the agent instead.
            {...(isSessionCard(feature) ? {} : { stages })}
            finished={finished}
            onChanged={onChanged}
            onEvent={onEvent}
            expandHref={`/session/${feature.id}`}
            visible={!!chatHost || activeDrawerTab === "activity"}
            blocked={
              noRepositories && !runActive
                ? { message: REPOSITORY_SETUP_MESSAGE, action: REPOSITORY_SETUP_ACTION, onFix: onOpenRepositories }
                : undefined
            }
          />
        )}
        </ConversationPlacement>
        </Tabs.Content>
        <Tabs.Content value="history" forceMount hidden={activeDrawerTab !== "history"} className="feature-pane">
        {/* Who moved this card, when, and what moved it. */}
          <section className="section">
            {detailsPending ? (
              <div className="skeleton-stack" aria-busy="true" aria-label="Loading history">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="history-row" aria-hidden="true">
                    <Skeleton height={12} width="5rem" />
                    <Skeleton height={12} width={`${55 - i * 5}%`} />
                  </div>
                ))}
              </div>
            ) : history.length === 0 ? (
              <p className="muted">{loadFailed ? "History could not be loaded." : "No history yet. Stage changes and approvals will appear here."}</p>
            ) : history.map((event) => (
              <div key={event.id} className="history-row">
                <span className="history-when">{formatWhen(event.at)}</span>
                <span className="history-what">
                  {describeEvent(event, stages)} <span className="muted">{triggerLabel(event)}</span>
                </span>
              </div>
            ))}
          </section>

        </Tabs.Content>
      </div>
    </aside>
    </Tabs.Root>
  );
}

/** A card title inside a sentence: whole, or cut at a word and marked. */
function clipTitle(title: string): string {
  return title.length > 60 ? `${title.slice(0, 60).replace(/\s+\S*$/, "")}…` : title;
}

function DiffView({ diff }: { diff: string }) {
  if (!diff.trim()) return null;
  return (
    <pre className="diff">
      {diff.split("\n").map((line, i) => (
        <span key={i} className={diffLineClass(line)}>
          {line}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}

function diffLineClass(line: string): string | undefined {
  if (line.startsWith("+++") || line.startsWith("---")) return "diff-file";
  if (line.startsWith("@@")) return "diff-hunk";
  if (line.startsWith("+")) return "diff-add";
  if (line.startsWith("-")) return "diff-del";
  return undefined;
}


function ExternalMark() {
  return (
    <svg
      className="pr-external"
      viewBox="0 0 16 16"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      aria-hidden="true"
    >
      <path d="M6.5 3H3.5A1.5 1.5 0 0 0 2 4.5v8A1.5 1.5 0 0 0 3.5 14h8a1.5 1.5 0 0 0 1.5-1.5v-3" />
      <path d="M9.5 2H14v4.5M14 2 7.5 8.5" />
    </svg>
  );
}

function stageName(id: string | null, stages: Stage[]): string {
  if (!id) return "Backlog";
  return stages.find((s) => s.id === id)?.name ?? "a removed stage";
}

function describeEvent(event: FeatureEvent, stages: Stage[]): string {
  if (event.kind === "stage_moved") {
    // A null destination is two stories, told apart by the trigger: a
    // backward move went to the backlog, a forward one left the last stage,
    // which is finishing.
    if (!event.toStageId && event.fromStageId && !event.trigger.endsWith("_back")) {
      // Off the last stage is finishing it. Off an earlier one is a card
      // marked done with stages to spare.
      const last = stages[stages.length - 1];
      return last && event.fromStageId !== last.id
        ? `Completed from ${stageName(event.fromStageId, stages)}`
        : `Finished ${stageName(event.fromStageId, stages)}`;
    }
    return `${stageName(event.fromStageId, stages)} to ${stageName(event.toStageId, stages)}`;
  }
  return `Status ${event.fromStatus ?? "new"} to ${event.toStatus ?? "unknown"}`;
}

/** Same 8px footprint as the dot. Animates dashoffset, a paint only. */
function GateTick({ index }: { index: number }) {
  return (
    <svg className="gate-tick" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
      <path
        d="M2.5 6.4 5 8.9 9.5 3.4"
        fill="none"
        stroke="var(--succeeded)"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        style={{ animationDelay: `${index * 40}ms` }}
      />
    </svg>
  );
}

function triggerLabel(event: FeatureEvent): string {
  return historyTriggerLabel(event.trigger, actorDisplayName(event.actorName, event.actorEmail));
}

function statusWords(status: string): string {
  switch (status) {
    case "backlog":
      return "in the backlog";
    case "active":
      return "in progress";
    case "gated":
      return "pending approval";
    case "done":
      return "completed";
    case "cancelled":
      return "cancelled";
    default:
      return status;
  }
}

function formatWhen(at: string): string {
  const date = new Date(at);
  return `${date.toLocaleDateString()} ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function artifactBaseName(path: string): string {
  return path.split("/").pop() ?? path;
}

const ARTIFACT_KIND_WORDS: Record<string, string> = {
  markdown: "Doc",
  mermaid: "Diagram",
  image: "Image",
  html: "Page",
  file: "File",
};

function artifactKindWords(kind: string): string {
  return ARTIFACT_KIND_WORDS[kind] ?? "File";
}
