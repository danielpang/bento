import type { LeafReview, NodeType, SpendTier, SwarmSpend, SwarmTask, TaskAttention, TaskStatus } from "./types.js";

/**
 * Builds the plan model that Tree and Outline both render: rollup, collapse,
 * positions, edges. Pure: `now` is passed in.
 */

/** A node card, in pixels. Roughly a title, a ring, a status, a cost. */
export const NODE_WIDTH = 184;
export const NODE_HEIGHT = 108;
export const COLUMN_GAP = 32;
export const ROW_GAP = 64;

export const COLUMN_PITCH = NODE_WIDTH + COLUMN_GAP;
export const ROW_PITCH = NODE_HEIGHT + ROW_GAP;

/**
 * Milliseconds a leaf may work before the console flags it. Mirrors the
 * server's `long_running` line.
 */
export const LONG_RUN_WARNING_MS = 20 * 60 * 1000;

const WORKING: TaskStatus[] = ["assigned", "working"];

/** Complete for the rollup. Only `done` counts; `landed` is not finished. */
function isDone(status: TaskStatus): boolean {
  return status === "done";
}

/** Cancelled leaves leave the rollup, or the swarm could never reach 100%. */
function isAbandoned(status: TaskStatus): boolean {
  return status === "cancelled";
}

/** `rootId` is the node the reopen made; `instruction` is the person's words. */
export interface FollowUp {
  rootId: string;
  instruction: string;
}

export interface SwarmNode {
  id: string;
  parentId: string | null;
  parentRelation: "contains" | "depends_on";
  childIds: string[];
  depth: number;
  title: string;
  nodeType: NodeType;
  status: TaskStatus;
  /** An agent is in a sandbox for this node, not inherited or queued. */
  agentActive: boolean;
  /**
   * Where a finished leaf's work is: in review, waiting to land, or failed to
   * land. Null otherwise.
   */
  landing: NodeLanding;
  review: LeafReview | null;
  /** Derived, not copied: see `attentionFor`. */
  attention: TaskAttention;
  weight: number;
  ownCost: SwarmSpend;
  /** Own plus the whole subtree's, rolled up here rather than by the server. */
  cost: SwarmSpend;
  /** Weighted share of this subtree's leaves that are done, 0 to 1. */
  completion: number;
  doneWeight: number;
  totalWeight: number;
  doneLeaves: number;
  totalLeaves: number;
  elapsedMs: number;
  /**
   * Milliseconds the agent has been in the sandbox, or null. elapsedMs
   * instead starts when the task was handed a run.
   */
  runningForMs: number | null;
  frontier: boolean;
  frontierPath: boolean;
  /**
   * The follow up this node belongs to, inherited down the subtree. Null on
   * the first pass.
   */
  followUp: FollowUp | null;
  collapsed: boolean;
  /** Inside somebody else's collapsed subtree. Never drawn in the tree. */
  hidden: boolean;
  x: number;
  y: number;
}

export interface SwarmEdge {
  id: string;
  parentId: string;
  childId: string;
  relation: "contains" | "depends_on";
  path: string;
  live: boolean;
}

export interface SwarmRollup {
  completion: number;
  doneWeight: number;
  totalWeight: number;
  doneLeaves: number;
  totalLeaves: number;
  cost: SwarmSpend;
}

export interface SwarmModel {
  /** Every task, in tree order (depth first, siblings by position). */
  nodes: SwarmNode[];
  byId: Map<string, SwarmNode>;
  edges: SwarmEdge[];
  /** The swarm itself: the root nobody stores. The headline number. */
  root: SwarmRollup;
  width: number;
  height: number;
  /** Tasks naming a parent that is not in the list, treated as roots. */
  orphanIds: string[];
}

export interface ModelOptions {
  /** Nodes a person opened by hand, which stay open however done they are. */
  expanded?: Iterable<string>;
  /** Nodes a person folded by hand, even while work below them is active. */
  folded?: Iterable<string>;
  /** Finished swarms keep their full tree visible unless a person folds it. */
  autoCollapseCompleted?: boolean;
  /** The instant the model is for. Passed, never read from the clock. */
  now?: number;
  /** How long a working leaf may run before it turns yellow. */
  longRunMs?: number;
  /**
   * When set, only these tasks are active. Omitted (fixtures), a working row
   * that names a run is active.
   */
  runningTaskIds?: ReadonlySet<string>;
  /** Agent start per task id, the long-run clock. Only read with runningTaskIds. */
  agentStartedAt?: ReadonlyMap<string, string>;
}

const NO_SPEND: SwarmSpend = { measuredUsd: 0, estimatedUsd: 0, assumedUsd: 0, notionalUsd: 0 };

export function addSpend(a: SwarmSpend, b: SwarmSpend): SwarmSpend {
  return {
    measuredUsd: a.measuredUsd + b.measuredUsd,
    estimatedUsd: a.estimatedUsd + b.estimatedUsd,
    assumedUsd: a.assumedUsd + b.assumedUsd,
    notionalUsd: a.notionalUsd + b.notionalUsd,
  };
}

/**
 * Whether this node wants a person. The clock can raise long_running before
 * the server does, and never downgrades an escalation.
 */
export function attentionFor(
  task: SwarmTask,
  now: number,
  longRunMs = LONG_RUN_WARNING_MS,
  /**
   * Omitted, the clock falls back to the task's own status and start. Passed,
   * even inactive, that fallback is off.
   */
  agent?: { active: boolean; startedAt: string | null },
): TaskAttention {
  // "Still running" needs an agent running now. Escalated stays until the
  // server takes it back.
  if (task.attention === "long_running") {
    const active = agent ? agent.active : task.nodeType === "leaf" && WORKING.includes(task.status);
    return active ? "long_running" : "none";
  }
  if (task.attention !== "none") return task.attention;
  if (agent) {
    if (!agent.active || task.nodeType !== "leaf" || !agent.startedAt) return "none";
    return elapsedFor({ startedAt: agent.startedAt, endedAt: null }, now) >= longRunMs ? "long_running" : "none";
  }
  if (task.nodeType !== "leaf" || !WORKING.includes(task.status)) return "none";
  return elapsedFor(task, now) >= longRunMs ? "long_running" : "none";
}

export function elapsedFor(task: Pick<SwarmTask, "startedAt" | "endedAt">, now: number): number {
  if (!task.startedAt) return 0;
  const started = new Date(task.startedAt).getTime();
  if (!Number.isFinite(started)) return 0;
  const ended = task.endedAt ? new Date(task.endedAt).getTime() : now;
  return Math.max(0, (Number.isFinite(ended) ? ended : now) - started);
}

/** Builds the whole model from the task rows, depth first. */
export function buildSwarmModel(tasks: SwarmTask[], options: ModelOptions = {}): SwarmModel {
  const now = options.now ?? 0;
  const longRunMs = options.longRunMs ?? LONG_RUN_WARNING_MS;
  const expanded = new Set(options.expanded ?? []);
  const folded = new Set(options.folded ?? []);

  const byId = new Map<string, SwarmNode>();
  const childIds = new Map<string, string[]>();
  const orphanIds: string[] = [];

  for (const task of tasks) {
    // An empty set means nobody is in a sandbox. Omitted is the fixture path.
    const runningTaskIds = options.runningTaskIds;
    const live = runningTaskIds !== undefined;
    const agentActive = runningTaskIds
      ? runningTaskIds.has(task.id)
      : task.status === "working" && task.assignedRunId !== null;
    const agentStartedAt = live ? options.agentStartedAt?.get(task.id) ?? null : null;
    byId.set(task.id, {
      id: task.id,
      parentId: task.parentId,
      parentRelation: task.parentRelation ?? "contains",
      childIds: [],
      depth: 0,
      title: task.title,
      nodeType: task.nodeType,
      status: task.status,
      agentActive,
      landing: nodeLanding(task),
      review: nodeReview(task),
      attention: attentionFor(task, now, longRunMs, live ? { active: agentActive, startedAt: agentStartedAt } : undefined),
      weight: Number.isFinite(task.weight) && task.weight > 0 ? task.weight : 1,
      ownCost: task.cost,
      cost: task.cost,
      completion: 0,
      doneWeight: 0,
      totalWeight: 0,
      doneLeaves: 0,
      totalLeaves: 0,
      elapsedMs: elapsedFor(task, now),
      runningForMs: agentStartedAt ? elapsedFor({ startedAt: agentStartedAt, endedAt: null }, now) : null,
      frontier: false,
      frontierPath: false,
      followUp: task.followUpInstruction
        ? { rootId: task.id, instruction: task.followUpInstruction }
        : null,
      collapsed: false,
      hidden: false,
      x: 0,
      y: 0,
    });
  }

  /* A missing parent makes a root: a planner's tree must still draw. */
  const roots: string[] = [];
  for (const task of tasks) {
    const parentId = task.parentId;
    if (parentId === null) {
      roots.push(task.id);
      continue;
    }
    if (!byId.has(parentId)) {
      orphanIds.push(task.id);
      roots.push(task.id);
      const node = byId.get(task.id);
      if (node) node.parentId = null;
      continue;
    }
    const siblings = childIds.get(parentId);
    if (siblings) siblings.push(task.id);
    else childIds.set(parentId, [task.id]);
  }

  const position = new Map(tasks.map((task) => [task.id, task.position]));
  const order = (a: string, b: string) =>
    (position.get(a) ?? 0) - (position.get(b) ?? 0) || a.localeCompare(b);
  roots.sort(order);
  for (const [id, kids] of childIds) {
    kids.sort(order);
    const node = byId.get(id);
    if (node) node.childIds = kids;
  }

  /* parentId comes from an agent, so visit each id once against cycles. */
  const seen = new Set<string>();
  const nodes: SwarmNode[] = [];

  function walk(id: string, depth: number, followUp: FollowUp | null): void {
    if (seen.has(id)) return;
    const node = byId.get(id);
    if (!node) return;
    seen.add(id);
    node.depth = depth;
    /* A node's own instruction wins over the inherited one. */
    node.followUp = node.followUp ?? followUp;
    nodes.push(node);
    for (const childId of node.childIds) walk(childId, depth + 1, node.followUp);
  }
  for (const id of roots) walk(id, 0, null);

  // Deepest first, so a parent reads figures its children have finished.
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const node = nodes[i]!;
    const kids = node.childIds.map((id) => byId.get(id)).filter((n): n is SwarmNode => !!n && seen.has(n.id));
    node.frontier = WORKING.includes(node.status) || node.attention !== "none";
    if (kids.length === 0) {
      const counted = !isAbandoned(node.status) && node.nodeType === "leaf";
      node.totalWeight = counted ? node.weight : 0;
      node.doneWeight = counted && isDone(node.status) ? node.weight : 0;
      node.totalLeaves = counted ? 1 : 0;
      node.doneLeaves = counted && isDone(node.status) ? 1 : 0;
      node.cost = node.ownCost;
      node.frontierPath = node.frontier;
    } else {
      /*
       * Own charges plus the subtree's. A row holds only its own task's
       * charges, so this counts each once.
       */
      let cost = node.ownCost;
      // A leaf with children is still work of its own and counts too.
      const ownLeaf = node.nodeType === "leaf" && !isAbandoned(node.status);
      let doneWeight = ownLeaf && isDone(node.status) ? node.weight : 0;
      let totalWeight = ownLeaf ? node.weight : 0;
      let doneLeaves = ownLeaf && isDone(node.status) ? 1 : 0;
      let totalLeaves = ownLeaf ? 1 : 0;
      let frontierPath = node.frontier;
      for (const kid of kids) {
        cost = addSpend(cost, kid.cost);
        doneWeight += kid.doneWeight;
        totalWeight += kid.totalWeight;
        doneLeaves += kid.doneLeaves;
        totalLeaves += kid.totalLeaves;
        frontierPath = frontierPath || kid.frontierPath;
      }
      node.cost = cost;
      node.doneWeight = doneWeight;
      node.totalWeight = totalWeight;
      node.doneLeaves = doneLeaves;
      node.totalLeaves = totalLeaves;
      node.frontierPath = frontierPath;
    }
    node.completion = node.totalWeight > 0 ? node.doneWeight / node.totalWeight : 0;
  }

  /*
   * Collapse, top down. A finished subtree folds, a hand-opened node stays
   * open, and nodes under a fold are hidden, not removed.
   */
  for (const node of nodes) {
    if (node.hidden) continue;
    const complete =
      options.autoCollapseCompleted !== false &&
      node.childIds.length > 0 &&
      node.totalLeaves > 0 &&
      node.doneLeaves === node.totalLeaves &&
      !node.frontierPath &&
      !expanded.has(node.id);
    if (node.childIds.length > 0 && (folded.has(node.id) || complete)) {
      node.collapsed = true;
      hideSubtree(node, byId);
    }
  }

  /*
   * Position. Each subtree is laid out once at x = 0 and reports its reach;
   * `offsetX` then places children in one pass. Never measure and place
   * separately: that doubles the work per level.
   */
  const shown = (node: SwarmNode): SwarmNode[] =>
    node.collapsed
      ? []
      : node.childIds.map((id) => byId.get(id)).filter((n): n is SwarmNode => !!n && !n.hidden && seen.has(n.id));
  const offsetX = new Map<string, number>();
  // Children packed left to right, shifted so the parent is centred.
  const spread = (children: SwarmNode[], row: number): { at: number[]; sizes: Extent[] } => {
    const sizes = children.map((child) => measure(child, row));
    const starts: number[] = [];
    let run = 0;
    for (const size of sizes) {
      starts.push(run - size.left);
      run += size.right - size.left + COLUMN_GAP;
    }
    const shift = -(starts[0]! + starts[starts.length - 1]!) / 2;
    return { at: starts.map((start) => start + shift), sizes };
  };
  const measure = (node: SwarmNode, y: number): Extent => {
    node.y = y;
    const extent = { left: 0, right: NODE_WIDTH, bottom: y + NODE_HEIGHT };
    const kids = shown(node);
    if (kids.length === 0) return extent;
    const { at, sizes } = spread(kids, y + ROW_PITCH);
    kids.forEach((kid, index) => {
      offsetX.set(kid.id, at[index]!);
      grow(extent, { left: sizes[index]!.left + at[index]!, right: sizes[index]!.right + at[index]!, bottom: sizes[index]!.bottom });
    });
    return extent;
  };
  const settle = (node: SwarmNode, x: number): void => {
    node.x = x;
    for (const kid of shown(node)) settle(kid, x + offsetX.get(kid.id)!);
  };

  const tops = nodes.filter((node) => node.depth === 0 && !node.hidden);
  let left = 0;
  let right = 0;
  let bottom = 0;
  if (tops.length > 0) {
    const { at, sizes } = spread(tops, 0);
    left = Math.min(...sizes.map((size, index) => size.left + at[index]!));
    right = Math.max(...sizes.map((size, index) => size.right + at[index]!));
    bottom = Math.max(...sizes.map((size) => size.bottom));
    // The leftmost card of the tree sits at x = 0.
    tops.forEach((top, index) => settle(top, at[index]! - left));
  }
  // A hidden node keeps the folded ancestor's place, not the origin.
  for (const node of nodes) {
    if (!node.hidden) continue;
    const anchor = visibleAncestor(node, byId);
    if (anchor) {
      node.x = anchor.x;
      node.y = anchor.y;
    }
  }

  const edges: SwarmEdge[] = [];
  for (const node of nodes) {
    if (node.hidden || node.collapsed) continue;
    for (const child of shown(node)) {
      edges.push({
        id: `${node.id}:${child.id}`,
        parentId: node.id,
        childId: child.id,
        relation: child.parentRelation,
        path: edgePath(node, child),
        live: child.frontierPath,
      });
    }
  }
  // Lit lines last, so they draw on top.
  edges.sort((a, b) => Number(a.live) - Number(b.live));

  let rootCost = NO_SPEND;
  let doneWeight = 0;
  let totalWeight = 0;
  let doneLeaves = 0;
  let totalLeaves = 0;
  for (const node of nodes) {
    if (node.depth !== 0) continue;
    rootCost = addSpend(rootCost, node.cost);
    doneWeight += node.doneWeight;
    totalWeight += node.totalWeight;
    doneLeaves += node.doneLeaves;
    totalLeaves += node.totalLeaves;
  }

  return {
    nodes,
    byId,
    edges,
    root: {
      completion: totalWeight > 0 ? doneWeight / totalWeight : 0,
      doneWeight,
      totalWeight,
      doneLeaves,
      totalLeaves,
      cost: rootCost,
    },
    width: right - left,
    height: bottom,
    orphanIds,
  };
}

interface Extent {
  left: number;
  right: number;
  bottom: number;
}

function grow(extent: Extent, by: Extent): void {
  extent.left = Math.min(extent.left, by.left);
  extent.right = Math.max(extent.right, by.right);
  extent.bottom = Math.max(extent.bottom, by.bottom);
}

function hideSubtree(node: SwarmNode, byId: Map<string, SwarmNode>): void {
  for (const childId of node.childIds) {
    const child = byId.get(childId);
    if (!child || child.hidden) continue;
    child.hidden = true;
    hideSubtree(child, byId);
  }
}

function visibleAncestor(node: SwarmNode, byId: Map<string, SwarmNode>): SwarmNode | null {
  let current = node.parentId ? byId.get(node.parentId) : null;
  while (current && current.hidden) current = current.parentId ? byId.get(current.parentId) : null;
  return current ?? null;
}

/** The line between rows. Children of one parent share the crossbar. */
export function edgePath(parent: Pick<SwarmNode, "x" | "y">, child: Pick<SwarmNode, "x" | "y">): string {
  return busPath(parent.x + NODE_WIDTH / 2, parent.y + NODE_HEIGHT, child.x + NODE_WIDTH / 2, child.y);
}

export function busPath(x1: number, y1: number, x2: number, y2: number): string {
  const dx = x2 - x1;
  if (Math.abs(dx) < 1) return `M ${round(x1)} ${round(y1)} V ${round(y2)}`;
  const mid = y1 + (y2 - y1) / 2;
  const r = Math.min(8, Math.abs(dx) / 2, (y2 - y1) / 4);
  const s = Math.sign(dx);
  return [
    `M ${round(x1)} ${round(y1)}`,
    `V ${round(mid - r)}`,
    `Q ${round(x1)} ${round(mid)}, ${round(x1 + s * r)} ${round(mid)}`,
    `H ${round(x2 - s * r)}`,
    `Q ${round(x2)} ${round(mid)}, ${round(x2)} ${round(mid + r)}`,
    `V ${round(y2)}`,
  ].join(" ");
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

export type NodeLanding = "waiting" | "failed" | "review" | null;

/**
 * "failed", "waiting" (accepted, in the merge queue) or "review". A failed
 * leaf is never "waiting": a leftover acceptance is about the attempt before.
 */
export function nodeLanding(task: {
  nodeType: NodeType;
  status: TaskStatus;
  report?: string | null;
  flags?: Record<string, unknown> | null;
}): NodeLanding {
  if (task.nodeType !== "leaf" || (task.status !== "working" && task.status !== "landed" && task.status !== "failed")) return null;
  if (typeof task.flags?.landingError === "string") return "failed";
  if (task.status === "failed") return null;
  if (task.status === "landed" || task.flags?.accepted === true) return "waiting";
  if (typeof task.report === "string" && task.report.trim() !== "") return "review";
  return null;
}

/**
 * Read only under a "review" landing, so a stale review cannot outlive an
 * optimistic accept or retry.
 */
export function nodeReview(task: Parameters<typeof nodeLanding>[0] & { review?: LeafReview | null }): LeafReview | null {
  return nodeLanding(task) === "review" ? task.review ?? "waiting" : null;
}

export interface OutlineRow {
  id: string;
  depth: number;
  title: string;
  parentRelation: "contains" | "depends_on";
  nodeType: NodeType;
  status: TaskStatus;
  agentActive: boolean;
  landing: NodeLanding;
  review: LeafReview | null;
  attention: TaskAttention;
  completion: number;
  cost: SwarmSpend;
  rolled: boolean;
  hasChildren: boolean;
  elapsedMs: number;
  runningForMs: number | null;
  doneLeaves: number;
  totalLeaves: number;
  followUp: FollowUp | null;
}

/** The outline, in tree order, off the same model. Folded nodes stay listed. */
export function outlineRows(model: SwarmModel): OutlineRow[] {
  return model.nodes.map((node) => ({
    id: node.id,
    depth: node.depth,
    title: node.title,
    parentRelation: node.parentRelation,
    nodeType: node.nodeType,
    status: node.status,
    agentActive: node.agentActive,
    landing: node.landing,
    review: node.review,
    attention: node.attention,
    completion: node.completion,
    cost: node.cost,
    rolled: node.childIds.length > 0,
    hasChildren: node.childIds.length > 0,
    elapsedMs: node.elapsedMs,
    runningForMs: node.runningForMs,
    doneLeaves: node.doneLeaves,
    totalLeaves: node.totalLeaves,
    followUp: node.followUp,
  }));
}

export function visibleNodes(model: SwarmModel): SwarmNode[] {
  return model.nodes.filter((node) => !node.hidden);
}

export interface RingGeometry {
  size: number;
  stroke: number;
  radius: number;
  centre: number;
  circumference: number;
  dash: number;
  gap: number;
}

/** One ring geometry for every size, so no two places round differently. */
export function ringGeometry(fraction: number, size: number, stroke: number): RingGeometry {
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const dash = circumference * clampFraction(fraction);
  return {
    size,
    stroke,
    radius,
    centre: size / 2,
    circumference,
    dash,
    gap: circumference - dash,
  };
}

/** 0 to 1, whatever arrives. A ring cannot be more than full. */
export function clampFraction(fraction: number): number {
  if (!Number.isFinite(fraction)) return 0;
  return Math.min(1, Math.max(0, fraction));
}

/** "60%", the way every ring's label prints it. Never rounds up to 100. */
export function formatCompletion(fraction: number): string {
  const clamped = clampFraction(fraction);
  const pct = clamped >= 1 ? 100 : Math.min(99, Math.floor(clamped * 100));
  return `${pct}%`;
}

/** A cache over the model, keyed on the exact inputs. */
export function createModelCache(): (tasks: SwarmTask[], options?: ModelOptions) => SwarmModel {
  let lastTasks: SwarmTask[] | null = null;
  let lastKey = "";
  let last: SwarmModel | null = null;
  return (tasks, options = {}) => {
    // An empty set and an omitted set are different answers and need
    // different keys.
    const running = options.runningTaskIds !== undefined
      ? `set:${[...options.runningTaskIds].sort().join(",")}`
      : "fallback";
    const started = [...(options.agentStartedAt?.entries() ?? [])]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([id, at]) => `${id}=${at}`)
      .join(",");
    const key = `${[...(options.expanded ?? [])].sort().join(",")}|${[...(options.folded ?? [])].sort().join(",")}|${options.autoCollapseCompleted !== false}|${options.now ?? 0}|${options.longRunMs ?? LONG_RUN_WARNING_MS}|${running}|${started}`;
    if (last && lastTasks === tasks && lastKey === key) return last;
    last = buildSwarmModel(tasks, options);
    lastTasks = tasks;
    lastKey = key;
    return last;
  };
}

/** Every tier in print order: most trustworthy first, the uncounted one last. */
export const SPEND_TIERS: SpendTier[] = ["measured", "estimated", "notional"];
