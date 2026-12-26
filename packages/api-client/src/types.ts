import type { AgentCli, CatalogProvider, FeatureStatus, GateCriteria, RunStatus, SandboxProvider, SwarmAccessState } from "@bento/core";

export interface Project {
  id: string;
  name: string;
  repoUrl: string | null;
  localPath: string | null;
  defaultBranch: string;
  autoStartPipeline: boolean;
  sessionAutoArchiveDays: number;
  /**
   * Always "auto" (a Fly sprite, then Modal, when hosted): nothing in the
   * product sets anything else.
   */
  sandboxProvider: SandboxProvider | null;
  linearCreateIssues: boolean;
  /**
   * The fallback Linear team for those issues. Key and name are kept so
   * settings need not call Linear.
   */
  linearTeamId: string | null;
  linearTeamKey: string | null;
  linearTeamName: string | null;
  linearProjectId: string | null;
  linearProjectName: string | null;
  /**
   * The Linear team cards are imported from, narrowed to a Linear project
   * when one is set.
   */
  linearImportTeamId: string | null;
  linearImportTeamKey: string | null;
  linearImportTeamName: string | null;
  linearImportProjectId: string | null;
  linearImportProjectName: string | null;
}

export interface Repository {
  id: string;
  projectId: string;
  name: string;
  localPath: string;
  repoUrl: string | null;
  githubRepoId: string | null;
  defaultBranch: string;
  /** Shell run once in a fresh sandbox: the project's own toolchain. */
  setupCommand: string | null;
  /** Shell the agent is told to run to prove its work. */
  testCommand: string | null;
}

/** One pull request a card has open, one per repository. */
export interface FeaturePullRequest {
  name: string;
  number: number;
  url: string;
}

/**
 * A card keeps every pull request it opened; `current` marks those on its
 * present branch.
 */
export interface FeaturePullRequestRecord extends FeaturePullRequest {
  branch: string;
  current: boolean;
}

/** "closed" is closed without merging; "unknown" covers every unreadable case. */
export interface FeaturePullRequestStatus {
  number: number;
  url: string;
  state: "merged" | "open" | "closed" | "unknown";
}

/**
 * "unknown" covers every unreadable case and is treated as not conflicting.
 * Only "conflicted" asks for anything.
 */
export interface FeatureMergeStatus {
  name: string;
  number: number;
  url: string;
  state: "clean" | "conflicted" | "unknown";
}

/** Only "failed" asks for anything in the drawer. */
export interface FeatureCheckStatus {
  name: string;
  number: number;
  url: string;
  state: "passed" | "pending" | "failed" | "unknown";
}

/** `installed` is null when it could not be determined, which is not "missing". */
export interface AgentTool {
  cli: string;
  label: string;
  binary: string;
  installed: boolean | null;
  installUrl: string;
  installCommand: string;
}

export interface Stage {
  id: string;
  pipelineId: string;
  position: number;
  name: string;
  slug: string;
  description: string;
  defaultAgentProfileId: string | null;
  gateType: "manual" | "auto";
  gateCriteria: GateCriteria;
  createPr: boolean;
}

export interface Pipeline {
  id: string;
  name: string;
  stages: Stage[];
}

export interface Feature {
  id: string;
  projectId: string;
  title: string;
  description: string;
  status: FeatureStatus;
  currentStageId: string | null;
  branchName: string | null;
  prNumber: number | null;
  prUrl?: string | null;
  /** The card this one was split out of, or null. */
  parentId?: string | null;
  /**
   * Started from the Sessions tab: no stage, no stage goal, and nothing
   * publishes on its own.
   */
  standalone?: boolean;
  archivedAt?: string | null;
}

export interface RelatedCard {
  id: string;
  title: string;
  status: FeatureStatus;
  currentStageId: string | null;
  stageName: string | null;
  runStatus: string | null;
  costUsd: number | null;
  prNumber: number | null;
  prUrl: string | null;
}

/** A card that was split and the cards it produced, or null. */
export interface RelatedGroup {
  parent: RelatedCard;
  children: RelatedCard[];
  /** Set only on a mid-level parent: the card this group's parent was split from. */
  partOf?: RelatedCard | null;
}

export interface AgentRun {
  id: string;
  checkpointId?: string | null;
  featureId: string;
  stageId: string;
  agentProfileId: string;
  status: RunStatus;
  /**
   * "judge" is the gate evaluator, "rebase" a resolve-conflicts run. Omitted
   * means work. Spend rollups skip judges.
   */
  role?: "stage" | "judge" | "rebase";
  cliSessionId: string | null;
  costUsd: string | null;
  error: string | null;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  /** Null until the run provisions, when provisioning failed, and on older runs. */
  sandboxProvider?: string | null;
  /** Null until the agent starts, and on older runs. */
  liveSession?: boolean | null;
  /** Continues the previous run's session. Set by the card route only. */
  continues?: boolean;
}

export interface AskedQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

export interface RunQuestion {
  id: string;
  runId: string;
  questions: AskedQuestion[];
  createdAt: string;
}

export interface QuestionChoice {
  question: string;
  selected: string[];
  other?: string;
}

/**
 * Cost is what the CLI printed; `runsWithoutCost` counts runs that printed
 * none. Finished work only, never judges.
 */
export interface ProjectUsage {
  totalUsd: number;
  totalRuns: number;
  runsWithoutCost: number;
  byStage: {
    stageId: string;
    agentProfileId: string;
    runs: number;
    costUsd: number;
  }[];
  byFeature: FeatureSpend[];
  /**
   * Swarm runs belong to no card, so they are absent from `byFeature`.
   * Optional for older servers.
   */
  bySwarm?: SwarmSpendRow[];
}

/**
 * Measured is tool printed, estimated is from tokens, notional is a
 * subscription list price. Assumed is legacy and zero.
 */
export interface SwarmSpendRow {
  swarmId: string;
  title: string;
  status: string;
  runs: number;
  runsWithoutCost: number;
  measuredUsd: number;
  estimatedUsd: number;
  assumedUsd: number;
  notionalUsd: number;
}

/** `costUsd` is null when no run reported a figure, which is not zero. */
export interface FeatureSpend {
  featureId: string;
  title: string;
  runs: number;
  costUsd: number | null;
  runsWithoutCost: number;
}

export type CompletionRange = "1d" | "1w" | "1m" | "3m" | "6m" | "1y";

/**
 * A card counts once, at its latest completion, while still done. Buckets are
 * contiguous, zero-filled, oldest first, in UTC.
 */
export interface ProjectCompletions {
  range: CompletionRange;
  bucketUnit: "hour" | "day" | "week" | "month";
  total: number;
  buckets: { start: string; completed: number }[];
}

export type AnalyticsRange = "3d" | "1w" | "2w" | "1m";

export type AnalyticsBucketUnit = "6h" | "day" | "week" | "month";

/** What to ask the Analytics route for: a preset, or two UTC dates (the last one included). */
export type AnalyticsQuery = { range: AnalyticsRange } | { from: string; to: string };

export interface AnalyticsTotals {
  cardsCreated: number;
  /** Done cards, each at its latest completion, and only while still done. */
  cardsCompleted: number;
  stageMoves: number;
  stageMovesByHand: number;
  stageMovesAutomatic: number;
  /** Finished runs: cards and swarms, judges left out, the usage rule. */
  runs: number;
  runsSucceeded: number;
  runsFailed: number;
  runsCancelled: number;
  /** The sum of what those runs reported; `runsWithoutCost` of them reported nothing. */
  spendUsd: number;
  runsWithoutCost: number;
}

/**
 * Buckets are cut on UTC boundaries, oldest first and zero-filled; the first
 * and last may be partial.
 */
export interface ProjectAnalytics {
  window: { range: AnalyticsRange | "custom"; from: string; to: string; bucketUnit: AnalyticsBucketUnit };
  totals: AnalyticsTotals;
  previous: AnalyticsTotals;
  buckets: { start: string; completed: number; created: number; stageMoves: number; runs: number }[];
  /** The pipeline's stages in order, then Done with a null id. */
  byStage: { stageId: string | null; name: string; position: number; movesIn: number; cardsNow: number }[];
  /** Cards with a run or a stage move in the window, spend measured over the window. */
  byFeature: (FeatureSpend & { stageMoves: number })[];
  /** Swarms with a run in the window, with the measured cost of those runs. */
  bySwarm: { swarmId: string; title: string; status: string; runs: number; runsWithoutCost: number; costUsd: number }[];
}

/** A card and its run history, summarized by the newest run. Judges are not counted. */
export interface ProjectSession {
  featureId: string;
  title: string;
  runCount: number;
  /** Null when no run on the card reported a cost, which is not zero. */
  totalCostUsd: number | null;
  latestRun: Pick<
    AgentRun,
    "id" | "status" | "agentProfileId" | "queuedAt" | "startedAt" | "endedAt" | "costUsd"
  > & {
    /** The run's agent by name, null when that agent no longer exists. */
    agentName?: string | null;
    /** That agent's harness and model, so a new session can start where this one did. */
    agentCli?: AgentCli | null;
    agentModel?: string | null;
  };
}

export interface AgentProfile {
  /** User-authored operating instructions, injected into stage prompts. */
  skill?: string | null;
  extraArgs?: string[];
  id: string;
  name: string;
  cli: AgentCli;
  model: string;
}

export interface GateCheck {
  id: string;
  criterion: { type: string; cmd?: string };
  status: "pending" | "passed" | "failed";
  detail: { message?: string } | null;
}

export interface GateState {
  status: FeatureStatus;
  currentStageId: string | null;
  checks: GateCheck[];
}

export interface ChangedFile {
  path: string;
  additions: number;
  deletions: number;
}

export interface StageArtifact {
  path: string;
  content: string;
}

export interface RepositoryChanges {
  name: string;
  branch: string;
  files: ChangedFile[];
  diff: string;
  truncated: boolean;
  artifacts: StageArtifact[];
}

export interface FeatureChanges {
  branch: string | null;
  repositories: RepositoryChanges[];
}

export type RunArtifactKind = "markdown" | "mermaid" | "image" | "html" | "theme" | "file";

/** A file an agent produced for people, captured when its run ended. Metadata only. */
export interface RunArtifact {
  id: string;
  runId: string;
  stageSlug: string;
  stageName: string;
  path: string;
  kind: RunArtifactKind;
  mime: string;
  size: number;
  createdAt: string;
}

export interface ProjectArtifactCard {
  featureId: string;
  title: string;
  artifactCount: number;
  kinds: RunArtifactKind[];
  latestCreatedAt: string;
  /** Every artifact's path on the card, newest first, for searching by file name. */
  paths: string[];
  preview: {
    artifactId: string;
    kind: RunArtifactKind;
    /** Present only for inline markdown, capped server-side. */
    markdownExcerpt?: string;
  };
}

export interface FlagSnapshot {
  /** Whether this user has beta features on, for the team they have open. */
  betaTesters: boolean;
  /**
   * Hosted only: the person's choice and whether their team allows beta. In
   * local mode the startup flag decides.
   */
  betaFeatures?: { enabled: boolean; allowed: boolean };
  /** Always "open" in local mode. Absent from an older server. */
  swarms?: SwarmAccessState;
  /** On the waitlist only: whether this person already asked to join it. */
  swarmWaitlistJoined?: boolean;
}

export interface FeatureEvent {
  id: string;
  kind: "stage_moved" | "status_changed";
  fromStageId: string | null;
  toStageId: string | null;
  fromStatus: string | null;
  toStatus: string | null;
  trigger: string;
  actorUserId: string | null;
  actorName: string | null;
  actorEmail: string | null;
  runId: string | null;
  detail: { failedCriteria?: string[] } | null;
  at: string;
}

/**
 * A swarm in the table's own names. Numerics arrive as strings, as Postgres
 * sends them.
 */
export interface SwarmRow {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  goal: string;
  status:
    | "draft"
    | "planning"
    | "running"
    | "paused"
    | "blocked"
    | "done"
    | "failed"
    | "cancelled"
    | "budget_exhausted"
    | "timed_out";
  pausedReason: "manual" | "budget" | "time_limit" | "attention" | "plan_limit" | "error" | "usage_limit" | null;
  pausedUntil?: string | null;
  branchName: string | null;
  deliverable?: "code" | "document";
  startBranch?: string | null;
  reopenCount?: number;
  planMode?: "goal" | "existing";
  budgetUsd: string | null;
  maxWorkers: number;
  timeLimitMin: number | null;
  spentMeasuredUsd: string;
  spentEstimatedUsd: string;
  spentAssumedUsd: string;
  spentNotionalUsd?: string;
  archivedAt: string | null;
  createdAt: string;
}

export interface SwarmSummaryRow extends SwarmRow {
  counts: { tasks: number; done: number; attention: number };
}

export interface SwarmTaskRow {
  id: string;
  parentId: string | null;
  position: number;
  nodeType: "plan" | "leaf";
  title: string;
  description: string;
  status: "open" | "assigned" | "working" | "landed" | "done" | "blocked" | "failed" | "cancelled";
  attention: string | null;
  weight: number;
  branchName: string | null;
  followUpInstruction?: string | null;
  costMeasuredUsd: string;
  costEstimatedUsd: string;
  costAssumedUsd: string;
  costNotionalUsd?: string;
  startedAt: string | null;
  endedAt: string | null;
  /** Where a reported leaf's review stands. Absent from an older server. */
  review?: SwarmLeafReview | null;
}

export type SwarmLeafReview = "waiting" | "reviewing" | "restarting" | "stopped" | "undecided";

export interface SwarmPlanSourceRow {
  id: string;
  position: number;
  kind: "file" | "website";
  name: string;
  url: string | null;
  mime: string;
  media: "text" | "pdf" | "image";
  size: number;
  hasText: boolean;
  byteSize: number | null;
}

export interface SwarmDetailResponse {
  plannerRuns?: { id: string; queuedAt: string; endedAt: string | null }[];
  swarm: SwarmRow;
  tasks: SwarmTaskRow[];
  planSources?: SwarmPlanSourceRow[];
  activeRuns: { id: string; role: string | null; status: string; swarmTaskId: string | null }[];
  landings?: {
    id: string;
    taskId: string;
    branchName: string | null;
    status: "queued" | "landing" | "landed" | "conflicted" | "failed" | "cancelled";
    attempt: number;
    error: string | null;
  }[];
  pullRequests?: { id: string; repoUrl: string; number: number; url: string; headSha: string | null }[];
}

export interface AgentModels {
  cli: string;
  source: "cli" | "catalog";
  refreshedAt?: string;
  providers: CatalogProvider[];
}
