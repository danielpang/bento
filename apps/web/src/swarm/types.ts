/**
 * What the swarm endpoints answer with, mostly in the table's names;
 * `client.ts` translates where they differ. Everything an agent wrote is
 * untrusted: rendered as text, reports as markdown with raw HTML off.
 */

export type SwarmStatus =
  | "planning"
  | "running"
  | "paused"
  | "waiting"
  | "done"
  | "stopped"
  | "budget_exhausted"
  | "timed_out"
  | "failed";

/** A plan node is decomposed further. A leaf is what a worker is given. */
export type NodeType = "plan" | "leaf";

export type TaskStatus =
  | "open"
  | "assigned"
  | "working"
  | "landed"
  | "done"
  | "blocked"
  | "failed"
  | "cancelled";

/**
 * Whether this node wants a person, and why. A second axis, not a status. The
 * reasons are the server's own words.
 */
export type TaskAttention =
  | "none"
  | "long_running"
  | "escalated"
  | "question"
  | "failed"
  | "conflict"
  | "budget"
  | "plan_limit";

/**
 * Not handed over, being reviewed, handed to a planner that failed or was
 * stopped, or handed over as often as it will be.
 */
export type LeafReview = "waiting" | "reviewing" | "restarting" | "stopped" | "undecided";

/**
 * Measured is tool reported, estimated is priced from tokens. The legacy
 * assumed field is never treated as spend.
 */
export interface SwarmSpend {
  measuredUsd: number;
  estimatedUsd: number;
  assumedUsd: number;
  /**
   * A list price a subscription already paid for (local installs). The budget
   * does not count it.
   */
  notionalUsd: number;
}

/**
 * Found by its `Bento-Task` trailer. Read from git, not stored: landing
 * rebases and every sha changes.
 */
export interface TaskCommit {
  sha: string;
  message: string;
  at: string;
  repository?: string;
}

/**
 * `runId` is the only record on a node that a resolver worked it. `detail` is
 * agent written: render as text, never interpret.
 */
export interface SwarmTaskEvent {
  id: string;
  kind: string;
  at: string;
  fromStatus: string | null;
  toStatus: string | null;
  runId: string | null;
  detail: Record<string, unknown> | null;
}

/**
 * Its own request (GET /api/swarms/:id/tasks/:taskId): commits cost a git
 * process per repository.
 */
export interface SwarmNodeDetail {
  taskId: string;
  commits: TaskCommit[];
  events: SwarmTaskEvent[];
  runs?: SwarmTaskRun[];
}

export interface SwarmTaskRun {
  id: string;
  status: string;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
  error: string | null;
  /** The sandbox provider the run ran on; absent or null when unknown. */
  sandboxProvider?: string | null;
  /** Milliseconds since an active run's last transcript line; null once it ends. */
  quietMs?: number | null;
}

export interface SwarmTask {
  id: string;
  /** Null at the top. The swarm itself is the root nobody stores. */
  parentId: string | null;
  parentRelation?: "contains" | "depends_on";
  /** Orders siblings, so the console never invents an order of its own. */
  position: number;
  title: string;
  description: string;
  nodeType: NodeType;
  status: TaskStatus;
  attention: TaskAttention;
  /** The planner's rough size, 1 to 5. Weights the rollup, never billed. */
  weight: number;
  assignedRunId: string | null;
  branchName: string | null;
  /** The agent a person chose for this leaf, or null for the swarm's worker. */
  agentProfileId: string | null;
  cost: SwarmSpend;
  /** Coordinator bookkeeping: retry counts, who blocked this, planner notes. */
  flags: Record<string, unknown>;
  /** What the worker said it did. Markdown, agent written. */
  report: string | null;
  /** What "done" means for this leaf, as the planner wrote it. */
  acceptanceCriteria: string[];
  /** What a reopen asked for, in the person's words. Null on first pass nodes. */
  followUpInstruction: string | null;
  startedAt: string | null;
  endedAt: string | null;
  commits: TaskCommit[];
  /** The server's answer from the retry route's own predicate. Absent reads as false. */
  canRetryLanding?: boolean;
  /** Where its report stands with the planner. Absent (a fixture, an older server) reads as not handed over. */
  review?: LeafReview | null;
}

export interface PlannerQuestion {
  id: string;
  text: string;
  askedAt: string;
  taskId: string | null;
}

export interface Swarm {
  id: string;
  projectId: string;
  name: string;
  slug: string;
  goal: string;
  status: SwarmStatus;
  pausedReason: "manual" | "budget" | "time_limit" | "attention" | "plan_limit" | "error" | "usage_limit" | null;
  /** When a swarm paused on its agents' usage limit starts again by itself. ISO. */
  pausedUntil: string | null;
  branchName: string | null;
  deliverable: "code" | "document";
  settings: SwarmSettings;
  /** The cap. Null means this swarm has none. */
  budgetUsd: number | null;
  maxWorkers: number;
  workers: number;
  workersActive: number;
  timeLimitMin: number | null;
  spend: SwarmSpend;
  startedAt: string | null;
  endedAt: string | null;
  createdAt: string;
  /** A failed swarm's machine is reaped a week after this. */
  updatedAt?: string | null;
  archivedAt: string | null;
  lastOpenedAt: string | null;
  question: PlannerQuestion | null;
  reopenCount: number;
  startBranch: string | null;
  /** Written by the planner from the goal, or handed over by the person. */
  planMode: "goal" | "existing";
}

/** An uploaded file or a page the server fetched. Metadata only. */
export interface SwarmPlanSource {
  id: string;
  position: number;
  kind: "file" | "website";
  name: string;
  /** The page's address, checked through `externalHttpUrl`; null on a file. */
  url: string | null;
  mime: string;
  media: "text" | "pdf" | "image";
  /** Characters of text. Zero for an image or a scanned PDF. */
  size: number;
  /** Whether there is text in it: false for an image or a scanned PDF. */
  hasText: boolean;
  /** Bytes in the store, for a PDF or an image. Null for text. */
  byteSize: number | null;
  /** Same origin, served by a route that resolves the swarm first. */
  contentPath: string;
}

/**
 * Metadata only: the bytes come from the artifact routes, which hold the
 * rules for serving agent output.
 */
export interface SwarmArtifact {
  id: string;
  runId: string;
  swarmTaskId: string | null;
  stageSlug: string;
  stageName: string;
  path: string;
  kind: "markdown" | "mermaid" | "image" | "html" | "file";
  mime: string;
  size: number;
  createdAt: string;
}

export interface SwarmSummary {
  id: string;
  projectId: string;
  name: string;
  status: SwarmStatus;
  createdAt: string;
  archivedAt: string | null;
  lastOpenedAt: string | null;
  /**
   * Rolled up by the server for swarms whose tree is not loaded. The open
   * swarm uses the page's own number.
   */
  completion: number;
}

export interface SwarmLanding {
  id: string;
  taskId: string;
  branchName: string | null;
  position: number;
  /** The server's own words: a second vocabulary lets a status match nothing. */
  status: "queued" | "landing" | "landed" | "conflicted" | "failed" | "cancelled";
  attempt: number;
  error: string | null;
  errorCode?: string | null;
  resolverRunId: string | null;
  /** When a queued row may be retried. Null or absent means now. */
  notBefore?: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface SwarmLedgerEntry {
  id: string;
  at: string;
  taskId: string | null;
  source: string;
  tier: SpendTier;
  usd: number;
}

export type SpendTier = "measured" | "estimated" | "assumed" | "notional";

export interface SwarmPullRequest {
  id: string;
  repoUrl: string;
  number: number;
  /**
   * Null when the console refused to link: `client.ts` passes the agent
   * written url through `externalHttpUrl`.
   */
  url: string | null;
  headSha: string | null;
}

export interface SwarmDetail {
  swarm: Swarm;
  tasks: SwarmTask[];
  /** Sum of recorded agent run durations. Waiting between runs is excluded. */
  agentTimeMs?: number;
  plannerRun?: SwarmPlannerRun | null;
  plannerRuns?: SwarmPlannerHistoryRun[];
  landings: SwarmLanding[];
  /** Counts include rows omitted from the short merge queue history. */
  landingSummary?: { total: number; committed: number };
  branchCheckout?: { mode: "worktree" | "remote"; released: boolean };
  ledger: SwarmLedgerEntry[];
  pullRequests: SwarmPullRequest[];
  planSources?: SwarmPlanSource[];
  /**
   * Absent (fixtures), a working row naming a run is active. An empty list
   * means nobody is in a sandbox.
   */
  runningTaskIds?: string[];
  /**
   * The exec time, or the claim time for older runs. Two agents on one node
   * keep the earlier.
   */
  agentStartedAt?: Record<string, string>;
  /**
   * Runs queued, starting or running, planner included. Absent reads as
   * unknown, not zero.
   */
  activeRunCount?: number;
}

/** Delivery retries do not change where a message belongs in the timeline. */
export interface SwarmPlannerHistoryRun {
  id: string;
  queuedAt: string;
  endedAt: string | null;
}

export interface SwarmPlannerRun {
  id: string;
  status: "queued" | "starting" | "running" | "succeeded" | "failed" | "cancelled";
  error: string | null;
  agent: { name: string; cli: string; model: string } | null;
  queuedAt: string;
  startedAt: string | null;
  endedAt: string | null;
}

/** How a swarm is run beyond its goal and ceilings. Every field has a default. */
export interface SwarmSettings {
  plannerProfileId: string | null;
  workerProfileId: string | null;
  judgeProfileId: string | null;
  completionCommand: string | null;
  /** 1: the planner writes the whole plan. More lets it hand parts to sub planners. */
  maxPlanDepth: number;
  plannerInstructions: string | null;
  workerInstructions: string | null;
}

export type SwarmSettingsChange = Partial<{
  /** The swarm's name. The route keeps it as `title`; the branch keeps the name it was created with. */
  title: string;
  plannerProfileId: string;
  workerProfileId: string;
  judgeProfileId: string | null;
  completionCommand: string | null;
  maxPlanDepth: number;
  plannerInstructions: string | null;
  workerInstructions: string | null;
  budgetUsd: number | null;
  timeLimitMin: number | null;
}>;

/** A text file, a PDF or image as bytes, or an address the server fetches. */
export type NewPlanSource =
  | { kind: "file"; name: string; content: string }
  | { kind: "file"; name: string; data: string; mime: string }
  | { kind: "website"; url: string };

export interface NewSwarmInput {
  projectId: string;
  plannerProfileId?: string;
  workerProfileId?: string;
  settings?: Partial<Omit<SwarmSettings, "plannerProfileId" | "workerProfileId">>;
  name: string;
  goal: string;
  planSources: NewPlanSource[];
  /**
   * "existing" builds the tree from the person's plan (sources or goal).
   * "goal" plans from scratch.
   */
  planMode: "goal" | "existing";
  start: { kind: "new-branch"; name: string } | { kind: "existing-branch"; name: string };
  deliverable: "code" | "document";
  budgetUsd: number | null;
  timeLimitMin?: number | null;
  workers: number;
  /** Plan only stops after the planner, before any worker starts. */
  planOnly: boolean;
}
