/**
 * Worker branch names, and the commit trailer that says which leaf made a
 * commit once it is on the swarm's branch.
 */

import type { swarmTasks } from "@bento/db";

type Task = typeof swarmTasks.$inferSelect;

/** Eight hex characters of the task id name its branch; the full id is on the trailer. */
const BRANCH_ID_CHARS = 8;

/**
 * The branch one leaf's worker commits on: `<swarm branch>-<task>`, not
 * `<swarm branch>/<task>`, because git cannot create a ref under a path that
 * is already a ref.
 */
export function workerBranchName(swarmBranch: string, taskId: string): string {
  return `${swarmBranch}-${taskId.slice(0, BRANCH_ID_CHARS)}`;
}

/**
 * Whether a branch name a person typed is safe to hand to git. Refused rather
 * than sanitized. A name that passes is one `git check-ref-format` accepts.
 */
export function isSafeBranchName(value: string): boolean {
  if (value.length === 0 || value.length > 200) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/")) return false;
  if (value.includes("..") || value.includes("@{")) return false;
  if (!/^[A-Za-z0-9._\-/]+$/.test(value)) return false;
  return value
    .split("/")
    .every(
      (segment) =>
        segment.length > 0
        && !segment.startsWith(".")
        && !segment.endsWith(".")
        && !segment.endsWith(".lock"),
    );
}

/** The trailer key. */
export const TASK_TRAILER = "Bento-Task";

export function taskTrailer(taskId: string): string {
  return `${TASK_TRAILER}: ${taskId}`;
}

/**
 * The task id a commit message claims, or null. Matched anywhere in the
 * message, because a rebase or squash can move it, and only when the value is
 * a uuid: the message is agent output.
 */
const TRAILER_LINE = new RegExp(`^[ \\t]*${TASK_TRAILER}[ \\t]*:[ \\t]*(\\S+)[ \\t]*$`, "im");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseTaskTrailer(message: string): string | null {
  const match = TRAILER_LINE.exec(message);
  if (!match?.[1]) return null;
  const value = match[1];
  return UUID.test(value) ? value.toLowerCase() : null;
}

/**
 * How a worker's branch lands on the swarm's branch. "rebase" (the default)
 * replays its commits and keeps history linear. "merge" makes one commit
 * carrying the trailer, for work a resolver already reconciled.
 */
export type LandingPolicy = "rebase" | "merge";

/**
 * Rebase unless a resolver set `landPolicy: "merge"`: its branch already
 * contains the swarm's branch.
 */
export function landingPolicyFor(task: Pick<Task, "flags">): LandingPolicy {
  return task.flags?.landPolicy === "merge" ? "merge" : "rebase";
}

export function landingMergeMessage(task: Pick<Task, "id" | "title">): string {
  return [`Land: ${task.title}`, "", taskTrailer(task.id)].join("\n");
}

/**
 * Shared with the worker prompt because the merge queue reads the result:
 * commits need the trailer, and a worker must not push.
 */
export function commitPolicyLines(branch: string, taskId: string): string[] {
  return [
    `Commit your work on ${branch}, which is already checked out. Do not create other branches, do not switch branches, and never commit to the swarm's branch or to the repository's default branch.`,
    `End every commit message with this line, exactly as written, on a line of its own:`,
    taskTrailer(taskId),
    "It is how Bento knows which commits belong to your task once they are on the swarm's branch.",
    "Do not push, do not merge, and do not open a pull request. Bento's merge queue lands your branch onto the swarm's branch, one branch at a time, and it is the only thing that pushes anywhere.",
  ];
}
