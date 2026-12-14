import { MAX_SWARM_WORKERS } from "@bento/core";
import { externalHttpUrl } from "../external-url.js";
import { buildSwarmModel } from "./layout.js";
import { draftSwarm, seedSwarms, summarise } from "./fixtures.js";
import type {
  NewSwarmInput,
  Swarm,
  SwarmArtifact,
  SwarmDetail,
  SwarmLanding,
  SwarmPlannerRun,
  SwarmPlanSource,
  SwarmNodeDetail,
  SwarmPullRequest,
  SwarmStatus,
  SwarmSummary,
  SwarmTask,
  SwarmSettingsChange,
  TaskAttention,
} from "./types.js";

/**
 * The one place the console talks to the swarm endpoints. Only routes the
 * server serves are in this interface: a method that quietly resolved would
 * be a button that only looks like it worked. Server rows are mapped to the
 * console's vocabulary here.
 */
export interface LandingPage {
  landings: SwarmLanding[];
  /** Where the next page starts, or null when this was the last. */
  next: number | null;
}

/** The pull requests one publish opened, and the repositories it could not. */
export interface SwarmPublishOutcome {
  pullRequests: { name: string; number: number; url: string | null }[];
  failures: { name: string; reason: string }[];
  /** GitHub's copy of the branch predates the last landing, and the machine that had the rest is gone. */
  behind: boolean;
}

export interface SwarmApi {
  listSwarms(projectId: string): Promise<SwarmSummary[]>;
  getSwarm(swarmId: string): Promise<SwarmDetail>;
  /** A page of finished merge queue rows, newest first, optionally searched. */
  listLandings(swarmId: string, input: { query?: string; offset: number }): Promise<LandingPage>;
  /** The agents a leaf can be handed to, names only. */
  listAgents(): Promise<SwarmAgent[]>;
  createSwarm(input: NewSwarmInput): Promise<SwarmDetail>;
  deleteSwarm(swarmId: string): Promise<void>;
  pauseSwarm(swarmId: string): Promise<void>;
  /** Resuming is starting: one route decides when a swarm may run. */
  resumeSwarm(swarmId: string): Promise<void>;
  retryPlanner(swarmId: string): Promise<void>;
  stopPlanner(swarmId: string): Promise<void>;
  /** Stops the agent on one leaf. The coordinator then fails the leaf, and a retry puts a new agent on it. */
  stopTaskWorker(swarmId: string, taskId: string): Promise<void>;
  stopSwarm(swarmId: string): Promise<void>;
  releaseSwarmBranch(swarmId: string): Promise<void>;
  /** Reopens a finished swarm on the same branch; raised ceilings travel with it. */
  reopenSwarm(
    swarmId: string,
    input: { instruction: string; budgetUsd?: number | null; timeLimitMin?: number | null },
  ): Promise<void>;
  archiveSwarm(swarmId: string): Promise<void>;
  restoreSwarm(swarmId: string): Promise<void>;
  setWorkers(swarmId: string, workers: number): Promise<void>;
  /** Changes how the swarm is run. Only given fields are sent; null clears one. */
  updateSettings(swarmId: string, change: SwarmSettingsChange): Promise<void>;
  /** An answer to the planner is a message to the planner. */
  answerQuestion(swarmId: string, questionId: string, text: string): Promise<void>;
  /** The planner thread persists independently of any one agent run. */
  listPlannerMessages(swarmId: string): Promise<SwarmPlannerMessage[]>;
  messagePlanner(swarmId: string, text: string): Promise<SwarmPlannerMessage>;
  /** Finishes a leaf because a person says it is finished. */
  markTaskDone(swarmId: string, taskId: string): Promise<void>;
  /**
   * Retry requeues a leaf with the failed attempt cleared (the reconciler
   * starts it). Cancel takes the subtree. Split replaces a leaf with tasks.
   * Reassign sets this leaf's agent; null restores the swarm's own.
   */
  retryTask(swarmId: string, taskId: string, reason?: string): Promise<void>;
  /** Starts a leaf over: new sandbox and branch, cut from the swarm's branch. */
  startTaskOver(swarmId: string, taskId: string): Promise<void>;
  /**
   * "combined": one pull request of the swarm's branch. "stacked": one per
   * landed task.
   */
  publishSwarm(swarmId: string, mode: "combined" | "stacked"): Promise<SwarmPublishOutcome>;
  retryLanding(swarmId: string, taskId: string): Promise<void>;
  cancelTask(swarmId: string, taskId: string): Promise<void>;
  splitTask(swarmId: string, taskId: string, children: { title: string; description?: string }[]): Promise<void>;
  /** Adds a ready task under a plan node. The planner is told and may object. */
  addTask(swarmId: string, parentId: string, task: { title: string; description?: string }): Promise<void>;
  reassignTask(swarmId: string, taskId: string, agentProfileId: string | null): Promise<void>;
  editTask(
    swarmId: string,
    taskId: string,
    edit: { title?: string; description?: string; weight?: number },
  ): Promise<void>;
  /** One node's commits and history, fetched on open: reading commits is costly. */
  getNode(swarmId: string, taskId: string): Promise<SwarmNodeDetail>;
  /** The swarm's artifacts. Its own request: the plan refetches on every event. */
  listArtifacts(swarmId: string): Promise<SwarmArtifact[]>;
  /** Messages a node's agent. `live`: heard now; otherwise the next agent gets it. */
  messageTask(swarmId: string, taskId: string, text: string): Promise<{ live: boolean }>;
  /**
   * The swarm's event stream. onReconnect fires after a drop: events are not
   * persisted, so the caller refetches. Returns the unsubscribe.
   */
  streamSwarm(swarmId: string, onEvent: () => void, onReconnect?: () => void): () => void;
}

export interface SwarmPlannerMessage {
  id: string;
  taskId: string | null;
  text: string;
  source: "person" | "system";
  status: "queued" | "sent" | "delivered";
  runId: string | null;
  createdAt: string;
}

/** The fixtures answer more than the routes do; only tests use the extra. */
export interface FixtureSwarmApi extends SwarmApi {
  createPullRequest(swarmId: string): Promise<SwarmPullRequest>;
}

/** The in-memory fixtures behind the same interface, for tests. */
export function fixtureSwarmApi(clock: () => number = () => Date.now()): FixtureSwarmApi {
  const byProject = new Map<string, SwarmDetail[]>();
  const plannerMessages = new Map<string, SwarmPlannerMessage[]>();
  let plannerMessageNumber = 0;

  function projectSwarms(projectId: string): SwarmDetail[] {
    const held = byProject.get(projectId);
    if (held) return held;
    const seeded = seedSwarms(projectId, clock());
    byProject.set(projectId, seeded);
    return seeded;
  }

  function find(swarmId: string): SwarmDetail | null {
    for (const details of byProject.values()) {
      const found = details.find((detail) => detail.swarm.id === swarmId);
      if (found) return found;
    }
    return null;
  }

  function mutate(swarmId: string, change: (detail: SwarmDetail) => void): Promise<void> {
    const detail = find(swarmId);
    if (detail) change(detail);
    return Promise.resolve();
  }

  return {
    listSwarms(projectId) {
      return Promise.resolve(
        projectSwarms(projectId).map((detail) =>
          // The same rollup the page draws, so a tab's ring and its
          // header's ring are one number computed one way.
          summarise(detail, buildSwarmModel(detail.tasks, { now: clock() }).root.completion),
        ),
      );
    },
    listLandings(swarmId, { query, offset }) {
      const detail = find(swarmId);
      if (!detail) return Promise.reject(new Error("not found"));
      const titles = new Map(detail.tasks.map((task) => [task.id, task.title]));
      const needle = query?.trim().toLowerCase() ?? "";
      const rows = detail.landings
        .filter((landing) => landing.status === "landed" || landing.status === "failed" || landing.status === "cancelled")
        .filter((landing) => !needle
          || (titles.get(landing.taskId) ?? "").toLowerCase().includes(needle)
          || (landing.branchName ?? "").toLowerCase().includes(needle))
        .sort((a, b) => (b.endedAt ?? "").localeCompare(a.endedAt ?? ""));
      const page = rows.slice(offset, offset + 50);
      return Promise.resolve({ landings: page, next: offset + 50 < rows.length ? offset + 50 : null });
    },
    getSwarm(swarmId) {
      const detail = find(swarmId);
      if (!detail) return Promise.reject(new Error("not found"));
      detail.swarm.lastOpenedAt = new Date(clock()).toISOString();
      return Promise.resolve(detail);
    },
    listAgents() {
      return Promise.resolve([
        { id: "agent-planner", name: "Swarm Planner", cli: "claude-code", model: "opus" },
        { id: "agent-worker", name: "Swarm Worker", cli: "codex", model: "gpt-5" },
      ]);
    },
    createSwarm(input) {
      const created = draftSwarm(input, clock());
      projectSwarms(input.projectId).push(created);
      return Promise.resolve(created);
    },
    deleteSwarm(swarmId) {
      for (const swarms of byProject.values()) {
        const index = swarms.findIndex((detail) => detail.swarm.id === swarmId);
        if (index !== -1) {
          swarms.splice(index, 1);
          return Promise.resolve();
        }
      }
      return Promise.reject(new Error("not found"));
    },
    pauseSwarm(swarmId) {
      return mutate(swarmId, (detail) => {
        detail.swarm.status = "paused";
        detail.swarm.pausedReason = "manual";
      });
    },
    retryPlanner(swarmId) {
      return mutate(swarmId, (detail) => {
        if (detail.plannerRun?.status === "failed") detail.plannerRun.status = "queued";
      });
    },
    stopPlanner(swarmId) {
      return mutate(swarmId, (detail) => {
        if (detail.plannerRun && ["queued", "starting", "running"].includes(detail.plannerRun.status)) {
          detail.plannerRun.status = "cancelled";
        }
      });
    },
    stopTaskWorker(swarmId, taskId) {
      return mutate(swarmId, (detail) => {
        const task = detail.tasks.find((row) => row.id === taskId);
        if (task) task.assignedRunId = null;
      });
    },
    resumeSwarm(swarmId) {
      return mutate(swarmId, (detail) => {
        detail.swarm.status = "running";
        detail.swarm.pausedReason = null;
      });
    },
    stopSwarm(swarmId) {
      return mutate(swarmId, (detail) => {
        detail.swarm.status = "stopped";
        detail.swarm.endedAt = new Date(clock()).toISOString();
      });
    },
    releaseSwarmBranch(swarmId) {
      return mutate(swarmId, (detail) => {
        detail.branchCheckout = { mode: "worktree", released: true };
      });
    },
    reopenSwarm(swarmId, input) {
      return mutate(swarmId, (detail) => {
        const followUp = detail.swarm.reopenCount + 1;
        detail.swarm.status = "running";
        detail.swarm.pausedReason = null;
        detail.swarm.endedAt = null;
        detail.swarm.archivedAt = null;
        detail.swarm.reopenCount = followUp;
        if (input.budgetUsd !== undefined) detail.swarm.budgetUsd = input.budgetUsd;
        if (input.timeLimitMin !== undefined) detail.swarm.timeLimitMin = input.timeLimitMin;
        const first = detail.tasks[0];
        if (!first) return;
        // A plan node at the top, the shape the server's routes produce.
        detail.tasks = [
          ...detail.tasks,
          {
            ...first,
            id: `${detail.swarm.id}-follow-up-${followUp}`,
            parentId: null,
            position: detail.tasks.filter((task) => task.parentId === null).length,
            nodeType: "plan",
            status: "open",
            attention: "none",
            title: `Follow up ${followUp}`,
            description: input.instruction,
            followUpInstruction: input.instruction,
            report: null,
            commits: [],
          },
        ];
      });
    },
    archiveSwarm(swarmId) {
      return mutate(swarmId, (detail) => {
        detail.swarm.archivedAt = new Date(clock()).toISOString();
      });
    },
    restoreSwarm(swarmId) {
      return mutate(swarmId, (detail) => {
        detail.swarm.archivedAt = null;
      });
    },
    setWorkers(swarmId, workers) {
      return mutate(swarmId, (detail) => {
        detail.swarm.workers = Math.max(1, Math.min(detail.swarm.maxWorkers, Math.round(workers)));
      });
    },
    updateSettings(swarmId, change) {
      return mutate(swarmId, (detail) => {
        const { budgetUsd, timeLimitMin, title, ...settings } = change;
        detail.swarm.settings = { ...detail.swarm.settings, ...settings };
        if (title !== undefined) detail.swarm.name = title;
        if (budgetUsd !== undefined) detail.swarm.budgetUsd = budgetUsd;
        if (timeLimitMin !== undefined) detail.swarm.timeLimitMin = timeLimitMin;
      });
    },
    answerQuestion(swarmId, questionId, text) {
      return mutate(swarmId, (detail) => {
        if (detail.swarm.question?.id !== questionId) return;
        detail.swarm.question = null;
        detail.swarm.status = "running";
        // The answer goes to the planner; the transcript is where it shows.
        void text;
      });
    },
    listPlannerMessages(swarmId) {
      return Promise.resolve([...(plannerMessages.get(swarmId) ?? [])]);
    },
    messagePlanner(swarmId, text) {
      plannerMessageNumber += 1;
      const message: SwarmPlannerMessage = {
        id: `planner-message-${plannerMessageNumber}`,
        taskId: null,
        text: text.trim(),
        source: "person",
        status: "queued",
        runId: null,
        createdAt: new Date(clock()).toISOString(),
      };
      plannerMessages.set(swarmId, [...(plannerMessages.get(swarmId) ?? []), message]);
      return Promise.resolve(message);
    },
    listArtifacts(swarmId) {
      // The fixtures capture nothing, so the list is empty, not invented.
      void swarmId;
      return Promise.resolve([]);
    },
    getNode(swarmId, taskId) {
      const detail = find(swarmId);
      const task = detail?.tasks.find((row) => row.id === taskId);
      // The fixtures carry commits on the task itself, and write no events.
      return Promise.resolve({ taskId, commits: task?.commits ?? [], events: [], runs: [] });
    },
    messageTask(swarmId, taskId, text) {
      void swarmId;
      void taskId;
      void text;
      return Promise.resolve({ live: false });
    },
    createPullRequest(swarmId) {
      const detail = find(swarmId);
      const pr: SwarmPullRequest = {
        id: `pr-${swarmId}`,
        repoUrl: "github.com/acme/storefront",
        number: 4200 + (detail?.pullRequests.length ?? 0),
        url: "https://github.com/acme/storefront/pull/4200",
        headSha: null,
      };
      if (detail) detail.pullRequests = [...detail.pullRequests, pr];
      return Promise.resolve(pr);
    },
    markTaskDone(swarmId, taskId) {
      return mutate(swarmId, (detail) => {
        detail.tasks = detail.tasks.map((task) =>
          task.id === taskId
            ? { ...task, status: "done", attention: "none", endedAt: new Date(clock()).toISOString() }
            : task,
        );
      });
    },
    /* The node controls, in memory; the server's subtree rules are not reproduced. */
    retryTask(swarmId, taskId, reason) {
      return mutate(swarmId, (detail) => {
        detail.tasks = detail.tasks.map((task) =>
          task.id === taskId
            ? { ...task, status: "assigned", attention: "none", report: null, endedAt: null,
                flags: reason ? { ...task.flags, rejection: reason } : task.flags }
            : task,
        );
      });
    },
    publishSwarm(swarmId, mode) {
      const detail = find(swarmId);
      const number = 4200 + (detail?.pullRequests.length ?? 0);
      const url = `https://github.com/acme/storefront/pull/${number}`;
      if (detail && mode === "combined") {
        detail.pullRequests = [...detail.pullRequests, {
          id: `pr-${swarmId}`,
          repoUrl: "github.com/acme/storefront",
          number,
          url,
          headSha: null,
        }];
      }
      return Promise.resolve({ pullRequests: [{ name: "storefront", number, url }], failures: [], behind: false });
    },
    startTaskOver(swarmId, taskId) {
      return mutate(swarmId, (detail) => {
        detail.tasks = detail.tasks.map((task) => {
          if (task.id !== taskId) return task;
          const retries = Number((task.flags as { retries?: unknown }).retries ?? 0);
          return { ...task, status: "assigned", attention: "none", report: null, endedAt: null,
            flags: { ...task.flags, landingError: undefined, retries: retries + 1 } };
        });
      });
    },
    retryLanding(swarmId, taskId) {
      return mutate(swarmId, (detail) => {
        detail.swarm.status = "running";
        detail.tasks = detail.tasks.map((task) => task.id === taskId
          ? { ...task, status: "landed", attention: "none", canRetryLanding: false, flags: { ...task.flags, landingError: undefined } }
          : task);
        detail.landings = detail.landings.map((landing) => landing.taskId === taskId && landing.status === "failed"
          ? { ...landing, status: "queued", error: null }
          : landing);
      });
    },
    cancelTask(swarmId, taskId) {
      return mutate(swarmId, (detail) => {
        const doomed = new Set<string>([taskId]);
        // The subtree, the way the server takes it: a plan node nobody
        // needs has no children anybody needs.
        for (let pass = 0; pass < 64; pass += 1) {
          const before = doomed.size;
          for (const task of detail.tasks) {
            if (task.parentId && doomed.has(task.parentId)) doomed.add(task.id);
          }
          if (doomed.size === before) break;
        }
        detail.tasks = detail.tasks.map((task) =>
          doomed.has(task.id)
            ? { ...task, status: "cancelled", attention: "none", endedAt: new Date(clock()).toISOString() }
            : task,
        );
      });
    },
    splitTask(swarmId, taskId, children) {
      return mutate(swarmId, (detail) => {
        const parent = detail.tasks.find((task) => task.id === taskId);
        if (!parent) return;
        detail.tasks = [
          ...detail.tasks.map((task) =>
            task.id === taskId ? { ...task, nodeType: "plan" as const, status: "open" as const } : task,
          ),
          ...children.map((child, index) => ({
            ...parent,
            id: `${taskId}-${index + 1}`,
            parentId: taskId,
            parentRelation: "contains" as const,
            position: index,
            nodeType: "leaf" as const,
            status: "open" as const,
            attention: "none" as const,
            title: child.title,
            description: child.description ?? "",
            report: null,
            commits: [],
          })),
        ];
      });
    },
    addTask(swarmId, parentId, task) {
      return mutate(swarmId, (detail) => {
        const parent = detail.tasks.find((row) => row.id === parentId);
        if (!parent) return;
        detail.tasks = [
          ...detail.tasks,
          {
            ...parent,
            id: `${parentId}-added-${detail.tasks.length}`,
            parentId,
            parentRelation: parent.nodeType === "leaf" ? "depends_on" as const : "contains" as const,
            position: detail.tasks.filter((row) => row.parentId === parentId).length,
            nodeType: "leaf" as const,
            status: "assigned" as const,
            attention: "none" as const,
            title: task.title,
            description: task.description ?? "",
            report: null,
            commits: [],
          },
        ];
      });
    },
    reassignTask(swarmId, taskId, agentProfileId) {
      return mutate(swarmId, (detail) => {
        detail.tasks = detail.tasks.map((task) => (task.id === taskId ? { ...task, agentProfileId } : task));
      });
    },
    editTask(swarmId, taskId, edit) {
      return mutate(swarmId, (detail) => {
        detail.tasks = detail.tasks.map((task) => (task.id === taskId ? { ...task, ...edit } : task));
      });
    },
    // Fixtures change only from here, so the stream is real but empty.
    streamSwarm() {
      return () => {};
    },
  };
}

/* The rows the server sends, and what the console calls them. */

/** The worker ceiling, re-exported so the stepper never exceeds the route's. */
export const WORKER_CEILING = MAX_SWARM_WORKERS;

/** A swarm row, as JSON. Numerics arrive as strings; timestamps as ISO. */
export interface WireSwarm {
  id: string;
  projectId: string;
  slug: string;
  title: string;
  goal: string;
  status: string;
  pausedReason: Swarm["pausedReason"];
  pausedUntil?: string | null;
  branchName: string | null;
  /* How it is run. Optional: an older server sends none, which reads as defaults. */
  plannerProfileId?: string | null;
  workerProfileId?: string | null;
  judgeProfileId?: string | null;
  completionCommand?: string | null;
  maxPlanDepth?: number;
  plannerInstructions?: string | null;
  workerInstructions?: string | null;
  budgetUsd: string | null;
  maxWorkers: number;
  timeLimitMin: number | null;
  spentMeasuredUsd: string;
  spentEstimatedUsd: string;
  spentAssumedUsd: string;
  /** Optional: a server older than the tier sends nothing, which reads as zero. */
  spentNotionalUsd?: string;
  /** Optional: absent (an older server) reads as a first-pass code swarm. */
  deliverable?: "code" | "document";
  startBranch?: string | null;
  reopenCount?: number;
  /** Optional for the same reason: a server older than the column sends nothing, and nothing reads as a planner that planned from the goal. */
  planMode?: "goal" | "existing";
  archivedAt: string | null;
  lastOpenedAt: string | null;
  createdAt: string;
  /** When the row last changed: what a failed swarm's machine grace is counted from. */
  updatedAt?: string | null;
}

export interface WireSwarmRow extends WireSwarm {
  counts: { tasks: number; done: number; attention: number };
}

export interface WireTask {
  id: string;
  parentId: string | null;
  parentRelation?: "contains" | "depends_on";
  position: number;
  title: string;
  description: string;
  nodeType: "plan" | "leaf";
  status: SwarmTask["status"];
  attention: string | null;
  weight: number;
  assignedRunId: string | null;
  branchName: string | null;
  agentProfileId?: string | null;
  flags: Record<string, unknown>;
  report: string | null;
  costMeasuredUsd: string;
  costEstimatedUsd: string;
  costAssumedUsd: string;
  costNotionalUsd?: string;
  /** Optional for the reason the swarm's deliverable is. */
  followUpInstruction?: string | null;
  startedAt: string | null;
  endedAt: string | null;
  /** The landing retry route's own answer for this task. Absent from an older server. */
  canRetryLanding?: boolean;
  review?: SwarmTask["review"];
}

export interface WireLanding {
  id: string;
  taskId: string;
  branchName: string | null;
  position: number;
  status: "queued" | "landing" | "landed" | "conflicted" | "failed" | "cancelled";
  attempt: number;
  error: string | null;
  errorCode?: string | null;
  resolverRunId: string | null;
  notBefore?: string | null;
  startedAt: string | null;
  endedAt: string | null;
}

export interface WireDetail {
  swarm: WireSwarm;
  tasks: WireTask[];
  agentTimeMs?: number;
  activeRuns: {
    id: string;
    role: string | null;
    status: string;
    swarmTaskId: string | null;
    /** When a worker claimed the run; the clock's fallback without `agentStartedAt`. */
    startedAt?: string | null;
    /** When the agent process started. Absent on a server from before that stamp. */
    agentStartedAt?: string | null;
  }[];
  plannerRun?: SwarmPlannerRun | null;
  plannerRuns?: SwarmDetail["plannerRuns"];
  /** Optional: a detail from a server that predates the merge queue has none. */
  landings?: WireLanding[];
  landingSummary?: { total: number; committed: number };
  branchCheckout?: { mode: "worktree" | "remote"; released: boolean };
  /** Optional for the same reason the landings are. */
  pullRequests?: WirePullRequest[];
  /** Optional for the same reason: a server older than plan sources sends none. */
  planSources?: WirePlanSource[];
}

export interface WirePlanSource {
  id: string;
  position: number;
  kind: "file" | "website";
  name: string;
  url: string | null;
  /* Optional: a server from before PDFs and images sends text only. */
  mime?: string;
  media?: "text" | "pdf" | "image";
  size: number;
  hasText?: boolean;
  byteSize?: number | null;
}

export interface WireNode {
  commits?: { repository?: string; sha: string; subject: string; at: string }[];
  events?: {
    id: string;
    kind: string;
    at: string;
    fromStatus: string | null;
    toStatus: string | null;
    runId: string | null;
    detail: Record<string, unknown> | null;
  }[];
  runs?: {
    id: string;
    status: string;
    queuedAt: string;
    startedAt: string | null;
    endedAt: string | null;
    error: string | null;
    sandboxProvider?: string | null;
    quietMs?: number | null;
  }[];
}

export interface WirePullRequest {
  id: string;
  repoUrl: string;
  number: number;
  url: string;
  headSha: string | null;
}

/** An agent profile's harness and model, shown when assigning swarm roles. */
export interface SwarmAgent {
  id: string;
  name: string;
  cli: string;
  model: string;
}

/** A numeric column, as JSON sends it. Absent and null both read as zero. */
const number = (value: string | null | undefined): number =>
  value === null || value === undefined ? 0 : Number(value);

/**
 * A swarm's status in the console's words. The server's blocked is "waiting";
 * cancelled is stopped. The two ceilings have their own words, moved by
 * raising the ceiling. A budget pause from an older server stays "paused",
 * since resuming moves that row.
 */
export function swarmStatusOf(row: { status: string; pausedReason: Swarm["pausedReason"] }): SwarmStatus {
  if (row.status === "paused") return "paused";
  if (row.status === "budget_exhausted") return "budget_exhausted";
  if (row.status === "timed_out") return "timed_out";
  if (row.status === "cancelled") return "stopped";
  if (row.status === "done") return "done";
  if (row.status === "failed") return "failed";
  /*
   * A question the swarm itself asked has no node, so the reason is on the
   * swarm and the status is left alone. The messages route clears it.
   */
  if (row.pausedReason === "attention") return "waiting";
  switch (row.status) {
    case "blocked":
      return "waiting";
    // Nothing writes draft today; it reads as planning.
    case "draft":
      return "planning";
    case "running":
      return "running";
    case "planning":
      return "planning";
    default:
      return "planning";
  }
}

/** A leaf's attention, in the server's words. An unknown word reads as escalated. */
const ATTENTION_WORDS: TaskAttention[] = [
  "long_running",
  "escalated",
  "question",
  "failed",
  "conflict",
  "budget",
  "plan_limit",
];

export function attentionOf(attention: string | null): TaskAttention {
  if (attention === null) return "none";
  const known = ATTENTION_WORDS.find((word) => word === attention);
  return known ?? "escalated";
}

export function toTask(row: WireTask): SwarmTask {
  return {
    id: row.id,
    parentId: row.parentId,
    parentRelation: row.parentRelation ?? "contains",
    position: row.position,
    title: row.title,
    description: row.description,
    nodeType: row.nodeType,
    status: row.status,
    attention: attentionOf(row.attention),
    weight: row.weight,
    assignedRunId: row.assignedRunId,
    branchName: row.branchName,
    agentProfileId: row.agentProfileId ?? null,
    cost: {
      measuredUsd: number(row.costMeasuredUsd),
      estimatedUsd: number(row.costEstimatedUsd),
      assumedUsd: number(row.costAssumedUsd),
      // Absent on a server that predates the tier, which reads as zero.
      notionalUsd: number(row.costNotionalUsd),
    },
    flags: row.flags,
    report: row.report,
    // The plan carries no acceptance criteria or per leaf commits yet.
    acceptanceCriteria: [],
    followUpInstruction: row.followUpInstruction ?? null,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
    commits: [],
    canRetryLanding: row.canRetryLanding === true,
    review: row.review ?? null,
  };
}

/**
 * `workers` is this swarm's ceiling (the stepper's); `maxWorkers` is the
 * route's. `workersActive` counts the detail's runs, so a summary row reads
 * as none.
 */
export function toSwarm(row: WireSwarm, workersActive = 0): Swarm {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.title,
    slug: row.slug,
    goal: row.goal,
    status: swarmStatusOf(row),
    pausedReason: row.pausedReason,
    pausedUntil: row.pausedUntil ?? null,
    branchName: row.branchName,
    deliverable: row.deliverable ?? "code",
    settings: {
      plannerProfileId: row.plannerProfileId ?? null,
      workerProfileId: row.workerProfileId ?? null,
      judgeProfileId: row.judgeProfileId ?? null,
      completionCommand: row.completionCommand ?? null,
      maxPlanDepth: row.maxPlanDepth ?? 1,
      plannerInstructions: row.plannerInstructions ?? null,
      workerInstructions: row.workerInstructions ?? null,
    },
    budgetUsd: row.budgetUsd === null ? null : Number(row.budgetUsd),
    maxWorkers: WORKER_CEILING,
    workers: row.maxWorkers,
    workersActive,
    timeLimitMin: row.timeLimitMin,
    spend: {
      measuredUsd: number(row.spentMeasuredUsd),
      estimatedUsd: number(row.spentEstimatedUsd),
      assumedUsd: number(row.spentAssumedUsd),
      notionalUsd: number(row.spentNotionalUsd),
    },
    // The rows carry creation and archive times only; the header's clock
    // falls back to creation.
    startedAt: null,
    endedAt: null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? null,
    archivedAt: row.archivedAt,
    lastOpenedAt: row.lastOpenedAt,
    // A planner's question reaches the board as attention on the node
    // that asked it. There is no question row to answer yet.
    question: null,
    reopenCount: row.reopenCount ?? 0,
    startBranch: row.startBranch ?? null,
    planMode: row.planMode ?? "goal",
  };
}

/** A strip row. Its ring is the server's count of finished tasks. */
export function toSummary(row: WireSwarmRow): SwarmSummary {
  return {
    id: row.id,
    projectId: row.projectId,
    name: row.title,
    status: swarmStatusOf(row),
    createdAt: row.createdAt,
    archivedAt: row.archivedAt,
    lastOpenedAt: row.lastOpenedAt,
    completion: row.counts.tasks === 0 ? 0 : row.counts.done / row.counts.tasks,
  };
}

/** `fetch` is an argument: a stored `window.fetch` throws when called unbound. */
export interface EventSourceLike {
  addEventListener(type: string, listener: () => void): void;
  close(): void;
}

export function httpSwarmApi(
  baseUrl = "",
  doFetch: typeof fetch = (input, init) => fetch(input, init),
  // An argument like fetch, and because Node has no EventSource.
  openStream: ((url: string) => EventSourceLike) | null =
    typeof EventSource === "undefined" ? null : (url) => new EventSource(url, { withCredentials: true }),
): SwarmApi {
  async function call<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await doFetch(`${baseUrl}${path}`, {
      credentials: "include",
      headers: init?.body ? { "content-type": "application/json" } : undefined,
      ...init,
    });
    if (!res.ok) throw new Error(errorText(await res.text()));
    return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
  }
  const post = <T>(path: string, body?: unknown) =>
    call<T>(path, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
  const patch = <T>(path: string, body: unknown) =>
    call<T>(path, { method: "PATCH", body: JSON.stringify(body) });

  return {
    async listSwarms(projectId) {
      const rows = await call<WireSwarmRow[]>(`/api/swarms?projectId=${encodeURIComponent(projectId)}`);
      return rows.map(toSummary);
    },
    async listLandings(swarmId, { query, offset }) {
      const params = new URLSearchParams({ offset: String(offset) });
      if (query?.trim()) params.set("q", query.trim());
      const page = await call<{ landings: WireLanding[]; next: number | null }>(`/api/swarms/${swarmId}/landings?${params}`);
      return { landings: page.landings.map(toLanding), next: page.next };
    },
    async getSwarm(swarmId) {
      const detail = await call<WireDetail>(`/api/swarms/${swarmId}`);
      return toDetail(detail);
    },
    async listAgents() {
      const rows = await call<SwarmAgent[]>("/api/profiles");
      return rows.map((row) => ({ id: row.id, name: row.name, cli: row.cli, model: row.model }));
    },
    async createSwarm(input) {
      /*
       * Only what the route takes. The starting branch is sent only when it
       * exists already (the server names a new one); the plan mode only when
       * not the default; sources only when present.
       */
      const created = await post<WireSwarm>("/api/swarms", {
        projectId: input.projectId,
        title: input.name,
        goal: input.goal,
        ...(input.plannerProfileId ? { plannerProfileId: input.plannerProfileId } : {}),
        ...(input.workerProfileId ? { workerProfileId: input.workerProfileId } : {}),
        deliverable: input.deliverable,
        ...input.settings,
        maxWorkers: input.workers,
        ...(input.budgetUsd === null ? {} : { budgetUsd: input.budgetUsd }),
        ...(input.timeLimitMin ? { timeLimitMin: input.timeLimitMin } : {}),
        ...(input.start.kind === "existing-branch" ? { startBranch: input.start.name } : {}),
        ...(input.planMode === "existing" ? { planMode: "existing" } : {}),
        ...(input.planSources.length > 0 ? { planSources: input.planSources } : {}),
      });
      return { swarm: toSwarm(created), tasks: [], landings: [], ledger: [], pullRequests: [] };
    },
    async pauseSwarm(swarmId) {
      await post(`/api/swarms/${swarmId}/pause`);
    },
    async resumeSwarm(swarmId) {
      await post(`/api/swarms/${swarmId}/start`);
    },
    async retryPlanner(swarmId) {
      await post(`/api/swarms/${swarmId}/planner/retry`);
    },
    async stopPlanner(swarmId) {
      await post(`/api/swarms/${swarmId}/planner/stop`);
    },
    async stopTaskWorker(swarmId, taskId) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/stop`);
    },
    async stopSwarm(swarmId) {
      await post(`/api/swarms/${swarmId}/cancel`);
    },
    async releaseSwarmBranch(swarmId) {
      await post(`/api/swarms/${swarmId}/branch/release`);
    },
    async deleteSwarm(swarmId) {
      await call<void>(`/api/swarms/${swarmId}`, { method: "DELETE" });
    },
    async reopenSwarm(swarmId, input) {
      // Ceilings travel only when the dialog collected them; absent leaves
      // the swarm's own.
      await post(`/api/swarms/${swarmId}/reopen`, {
        instruction: input.instruction,
        ...(input.budgetUsd === undefined ? {} : { budgetUsd: input.budgetUsd }),
        ...(input.timeLimitMin === undefined ? {} : { timeLimitMin: input.timeLimitMin }),
      });
    },
    async archiveSwarm(swarmId) {
      await patch(`/api/swarms/${swarmId}`, { archived: true });
    },
    async restoreSwarm(swarmId) {
      await patch(`/api/swarms/${swarmId}`, { archived: false });
    },
    async setWorkers(swarmId, workers) {
      await patch(`/api/swarms/${swarmId}`, { maxWorkers: workers });
    },
    async updateSettings(swarmId, change) {
      // Only what changed: an absent field is "leave it" on the route,
      // and null is "clear it".
      const body = Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined));
      if (Object.keys(body).length > 0) await patch(`/api/swarms/${swarmId}`, body);
    },
    async markTaskDone(swarmId, taskId) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/done`);
    },
    async retryTask(swarmId, taskId, reason) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/retry`, reason ? { reason } : {});
    },
    async publishSwarm(swarmId, mode) {
      const result = await post<{
        pullRequests: { name: string; prNumber: number; url: string }[];
        failures: { name: string; reason: string }[];
        behind?: boolean;
      }>(`/api/swarms/${swarmId}/publish`, { mode });
      return {
        pullRequests: result.pullRequests.map((pr) => ({ name: pr.name, number: pr.prNumber, url: externalHttpUrl(pr.url) })),
        failures: result.failures,
        behind: result.behind === true,
      };
    },
    async startTaskOver(swarmId, taskId) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/retry`, { fresh: true });
    },
    async retryLanding(swarmId, taskId) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/landing/retry`);
    },
    async cancelTask(swarmId, taskId) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/cancel`);
    },
    async splitTask(swarmId, taskId, children) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/split`, { children });
    },
    async addTask(swarmId, parentId, task) {
      await post(`/api/swarms/${swarmId}/tasks`, { parentId, ...task });
    },
    async reassignTask(swarmId, taskId, agentProfileId) {
      await post(`/api/swarms/${swarmId}/tasks/${taskId}/reassign`, { agentProfileId });
    },
    async editTask(swarmId, taskId, edit) {
      await patch(`/api/swarms/${swarmId}/tasks/${taskId}`, edit);
    },
    async listArtifacts(swarmId) {
      return call<SwarmArtifact[]>(`/api/swarms/${swarmId}/artifacts`);
    },
    async getNode(swarmId, taskId) {
      const node = await call<WireNode>(`/api/swarms/${swarmId}/tasks/${taskId}`);
      return toNode(taskId, node);
    },
    async messageTask(swarmId, taskId, text) {
      const row = await post<{ live?: boolean }>(`/api/swarms/${swarmId}/messages`, { text, taskId });
      return { live: row.live === true };
    },
    async listPlannerMessages(swarmId) {
      const rows = await call<SwarmPlannerMessage[]>(`/api/swarms/${swarmId}/messages`);
      return rows.filter((row) => row.taskId === null && row.source === "person");
    },
    async messagePlanner(swarmId, text) {
      return post<SwarmPlannerMessage>(`/api/swarms/${swarmId}/messages`, { text });
    },
    streamSwarm(swarmId, onEvent, onReconnect) {
      // No EventSource (server rendering, tests) is not an error.
      if (!openStream) return () => {};
      const source = openStream(`${baseUrl}/api/swarms/${swarmId}/events`);
      let opened = false;
      source.addEventListener("open", () => {
        // The first open is the subscription; a later one is the
        // stream coming back, and whatever it missed is not replayed.
        if (opened) onReconnect?.();
        opened = true;
      });
      source.addEventListener("swarm_event", () => onEvent());
      return () => source.close();
    },
    async answerQuestion(swarmId, questionId, text) {
      // The server does not track which question is answered: the planner
      // hears a message.
      void questionId;
      await post(`/api/swarms/${swarmId}/messages`, { text });
    },
  };
}

export function toDetail(detail: WireDetail): SwarmDetail {
  const working = detail.activeRuns.filter((run) => run.role === "worker").length;
  return {
    swarm: toSwarm(detail.swarm, working),
    tasks: detail.tasks.map(toTask),
    agentTimeMs: Number(detail.agentTimeMs ?? 0),
    plannerRun: detail.plannerRun ?? null,
    plannerRuns: detail.plannerRuns,
    landings: (detail.landings ?? []).map(toLanding),
    landingSummary: detail.landingSummary,
    branchCheckout: detail.branchCheckout,
    // The ledger is not served yet, so nothing is drawn.
    ledger: [],
    pullRequests: (detail.pullRequests ?? []).map(toPullRequest),
    planSources: (detail.planSources ?? []).map((row) => toPlanSource(row, detail.swarm.id)),
    ...agentsInSandbox(detail),
    activeRunCount: detail.activeRuns.length,
  };
}

/**
 * Tasks whose agent is in a sandbox (status `running`, set as the executor
 * execs it), and since when: the agent start, else the claim. A planner's run
 * is on no node. Two agents on a node keep the earlier.
 */
export function agentsInSandbox(detail: Pick<WireDetail, "tasks" | "activeRuns">): {
  runningTaskIds: string[];
  agentStartedAt: Record<string, string>;
} {
  const runningTaskIds: string[] = [];
  const agentStartedAt: Record<string, string> = {};
  for (const run of detail.activeRuns) {
    if (run.status !== "running") continue;
    const taskId = run.swarmTaskId;
    if (!taskId) continue;
    if (!runningTaskIds.includes(taskId)) runningTaskIds.push(taskId);
    const clock = run.agentStartedAt ?? run.startedAt ?? null;
    if (!clock) continue;
    const current = agentStartedAt[taskId];
    const nextMs = Date.parse(clock);
    const currentMs = current ? Date.parse(current) : Number.POSITIVE_INFINITY;
    if (Number.isFinite(nextMs) && nextMs < currentMs) agentStartedAt[taskId] = clock;
  }
  return { runningTaskIds, agentStartedAt };
}

/** One plan source. Its url becomes an `href`, so it is checked. */
export function toPlanSource(row: WirePlanSource, swarmId: string): SwarmPlanSource {
  return {
    id: row.id,
    position: row.position,
    kind: row.kind,
    name: row.name,
    url: row.url === null ? null : externalHttpUrl(row.url),
    mime: row.mime ?? "text/plain",
    media: row.media ?? "text",
    size: Number(row.size),
    hasText: row.hasText ?? Number(row.size) > 0,
    byteSize: row.byteSize ?? null,
    contentPath: `/api/swarms/${encodeURIComponent(swarmId)}/plan-sources/${encodeURIComponent(row.id)}/content`,
  };
}

/**
 * One pull request the swarm opened. The url goes through `externalHttpUrl`:
 * a `javascript:` href would run on the console's origin. Null draws a chip
 * with no link.
 */
export function toPullRequest(row: WirePullRequest): SwarmPullRequest {
  return {
    id: row.id,
    repoUrl: row.repoUrl,
    number: row.number,
    url: externalHttpUrl(row.url),
    headSha: row.headSha,
  };
}

/** A node's commits and history. The server's commit `subject` is the message here. */
export function toNode(taskId: string, node: WireNode): SwarmNodeDetail {
  return {
    taskId,
    commits: (node.commits ?? []).map((commit) => ({
      sha: commit.sha,
      message: commit.subject,
      at: commit.at,
      ...(commit.repository ? { repository: commit.repository } : {}),
    })),
    events: (node.events ?? []).map((event) => ({
      id: event.id,
      kind: event.kind,
      at: event.at,
      fromStatus: event.fromStatus,
      toStatus: event.toStatus,
      runId: event.runId,
      detail: event.detail,
    })),
    runs: (node.runs ?? []).map((run) => ({ ...run })),
  };
}

/** One merge queue row, copied field by field so new columns are opted in. */
function toLanding(landing: WireLanding): SwarmLanding {
  return {
    id: landing.id,
    taskId: landing.taskId,
    branchName: landing.branchName,
    position: landing.position,
    status: landing.status,
    attempt: landing.attempt,
    error: landing.error,
    errorCode: landing.errorCode ?? null,
    resolverRunId: landing.resolverRunId,
    notBefore: landing.notBefore ?? null,
    startedAt: landing.startedAt,
    endedAt: landing.endedAt,
  };
}

/** The error in the server's own words, not the raw JSON body. */
function errorText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === "string" && parsed.error.trim() !== "") return parsed.error;
    /* zValidator answers with a whole ZodError; say its first issue, by field. */
    const issues = (parsed.error as { issues?: { path?: unknown[]; message?: string }[] } | undefined)?.issues;
    const first = Array.isArray(issues) ? issues[0] : undefined;
    if (first?.message) {
      const field = Array.isArray(first.path) ? first.path.filter((part) => typeof part === "string").join(".") : "";
      return field ? `${field}: ${first.message}` : first.message;
    }
  } catch {
    // Not JSON. The body is the best there is.
  }
  return body || "The request failed.";
}

/** What the console uses: the server. */
export const swarmApi: SwarmApi = httpSwarmApi();
