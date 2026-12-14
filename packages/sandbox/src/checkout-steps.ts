import { ProvisionFailure, checkoutScriptBlame, type ProvisionBlame, type SandboxHandle } from "./driver.js";
import { shellQuote, shellQuotePart } from "./shell.js";
import { fetchStartBundleCommand } from "./start-bundle.js";

/**
 * One script of a checkout, run on its own so a failure is judged by the step
 * that failed.
 */
export interface CheckoutStep {
  script: string;
  /**
   * A "remote" or "branch" failure git explains is the project's. "local"
   * works only on what Bento put in the machine, so it never is.
   */
  source: "remote" | "branch" | "local";
}

export interface CheckoutInput {
  dir: string;
  cloneUrl?: string | undefined;
  branch: string;
  baseBranch: string;
  /**
   * A seed bundle already in the machine, with the swarm's start bundle
   * beside it. When present, the remote is never read.
   */
  seed?: { bundlePath: string; start?: { bundlePath: string; branch: string } | undefined } | undefined;
}

/** Each step is safe to run twice: a driver retries one whose connection dropped. */
export function checkoutSteps(input: CheckoutInput): CheckoutStep[] {
  const dir = shellQuote(input.dir);
  const branch = shellQuote(input.branch);
  /*
   * A seeded checkout has no origin, and comparing against an empty string
   * would delete the workspace on every re-provision.
   */
  const verifyIdentity = input.cloneUrl
    ? [
        `if [ -d ${dir}/.git ]; then`,
        `  current_origin=$(git -C ${dir} remote get-url origin 2>/dev/null || true)`,
        `  if [ "$current_origin" != ${shellQuote(input.cloneUrl)} ]; then rm -rf ${dir}; fi`,
        "fi",
      ]
    : [];
  // The first checkout fails on every new branch, and says so; that line
  // is not a reason, so it is not kept.
  const switchBranch = (startRef?: string) =>
    `cd ${dir} && (git checkout ${branch} 2>/dev/null || git checkout -b ${branch}${startRef ? ` ${shellQuote(startRef)}` : ""})`;

  if (input.seed) {
    const bundle = shellQuote(input.seed.bundlePath);
    const base = shellQuotePart(input.baseBranch);
    const start = input.seed.start;
    return [
      {
        source: "local",
        script: [
          "set -eu",
          ...verifyIdentity,
          `if [ -d ${dir}/.git ]; then`,
          `  cd ${dir} && git fetch ${bundle} refs/heads/${base}:refs/remotes/origin/${base}`,
          "else",
          `  git clone ${bundle} ${dir}`,
          ...(input.cloneUrl ? [`  cd ${dir} && git remote set-url origin ${shellQuote(input.cloneUrl)}`] : []),
          "fi",
        ].join("\n"),
      },
      /*
       * A swarm worker starts from the swarm's unpushed branch: a second
       * bundle, fetched after the seed that holds its prerequisite.
       */
      ...(start
        ? [{ source: "local" as const, script: ["set -eu", fetchStartBundleCommand(input.dir, start.bundlePath, start.branch)].join("\n") }]
        : []),
      // Cut from refs the bundles above brought in, which are Bento's.
      { source: "local", script: ["set -eu", switchBranch(start ? start.branch : `origin/${input.baseBranch}`)].join("\n") },
    ];
  }

  if (!input.cloneUrl) return [];
  return [
    {
      source: "remote",
      script: [
        "set -eu",
        ...verifyIdentity,
        `if [ -d ${dir}/.git ]; then`,
        `  cd ${dir} && git fetch --all --prune`,
        "else",
        `  git clone ${shellQuote(input.cloneUrl)} ${dir}`,
        "fi",
      ].join("\n"),
    },
    { source: "branch", script: ["set -eu", switchBranch()].join("\n") },
  ];
}

/**
 * `err` carries `exitCode` and `stderr` when the script exited. An error
 * without them is the machine's.
 */
export function checkoutStepFailure(provider: SandboxHandle["provider"], step: CheckoutStep, err: unknown): ProvisionFailure {
  if (err instanceof ProvisionFailure) return err;
  return new ProvisionFailure(provider, "checkout", checkoutStepBlame(step, err), err);
}

function checkoutStepBlame(step: CheckoutStep, err: unknown): ProvisionBlame {
  if (step.source === "local") return "provider";
  const { exitCode, stderr } = (typeof err === "object" && err !== null ? err : {}) as { exitCode?: unknown; stderr?: unknown };
  return checkoutScriptBlame(typeof exitCode === "number" ? exitCode : undefined, typeof stderr === "string" ? stderr : "");
}
