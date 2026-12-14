import { useMemo, useState } from "react";
import { Modal } from "./Modal.js";
import { cappedUsd, formatUsd, spendParts } from "../swarm/money.js";
import type { Swarm, SwarmLanding, SwarmPullRequest } from "../swarm/types.js";

/**
 * Taking a finished swarm up again: shows what it cost, what the follow up
 * does (one plan node, same branch and pull requests), and the open pull
 * requests. `ceilingRefusal` says when a ceiling must be raised first.
 */
export function ReopenDialog({
  swarm,
  pullRequests,
  landings,
  busy,
  onClose,
  onReopen,
}: {
  swarm: Swarm;
  pullRequests: SwarmPullRequest[];
  landings: SwarmLanding[];
  busy?: boolean;
  onClose: () => void;
  onReopen: (input: { instruction: string; budgetUsd?: number | null; timeLimitMin?: number | null }) => void;
}) {
  const [instruction, setInstruction] = useState("");
  const [budget, setBudget] = useState(swarm.budgetUsd === null ? "" : String(swarm.budgetUsd));
  const [timeLimit, setTimeLimit] = useState(swarm.timeLimitMin === null ? "" : String(swarm.timeLimitMin));

  const spent = cappedUsd(swarm.spend);
  const budgetUsd = budget.trim() === "" ? null : Number(budget);
  const timeLimitMin = timeLimit.trim() === "" ? null : Number(timeLimit);
  const budgetChanged = budgetUsd !== swarm.budgetUsd;
  const timeLimitChanged = timeLimitMin !== swarm.timeLimitMin;

  const refusal = useMemo(
    () => ceilingRefusal(swarm, spent, budgetUsd, timeLimitMin),
    [swarm, spent, budgetUsd, timeLimitMin],
  );

  const landed = landings.filter((landing) => landing.status === "landed").length;
  const ready = instruction.trim() !== "" && refusal === null;

  function submit() {
    if (!ready) return;
    onReopen({
      instruction: instruction.trim(),
      // Only the fields the person changed are sent, so an untouched ceiling
      // is not rewritten.
      ...(budgetChanged ? { budgetUsd } : {}),
      ...(timeLimitChanged ? { timeLimitMin } : {}),
    });
  }

  return (
    <Modal
      title="Reopen this swarm"
      description="The same swarm, the same branch, and the pull requests it already opened."
      large
      onClose={onClose}
      actions={
        <>
          <button className="btn btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary" disabled={!ready || busy} onClick={submit}>
            Reopen
          </button>
        </>
      }
    >
      <div className="swarm-reopen">
        <label className="field">
          <span className="label">What the follow up should do</span>
          <textarea
            className="input"
            rows={4}
            autoFocus
            value={instruction}
            placeholder="Address the review comments on the totals module."
            onChange={(e) => setInstruction(e.target.value)}
          />
          <span className="muted">
            The planner reads this and decides what it involves. It goes under a new plan node at the top of the
            tree, and everything the first pass finished is left as it is.
          </span>
        </label>

        <section className="swarm-reopen-ledger">
          <span className="label">Cost so far</span>
          <ul className="swarm-tiers swarm-tiers-inline">
            {spendParts(swarm.spend).map((part) => (
              <li key={part.tier} title={part.note}>
                <span className="swarm-tier-value spend-figure">{formatUsd(part.usd)}</span>
                <span className="swarm-tier-label">{part.label}</span>
              </li>
            ))}
          </ul>
          <p className="muted">
            {swarm.budgetUsd === null
              ? `${formatUsd(spent)} spent, against no budget. A follow up spends on top of that.`
              : `${formatUsd(spent)} of ${formatUsd(swarm.budgetUsd)} spent. A follow up spends on top of that, so it needs room under the budget below.`}
          </p>
        </section>

        <div className="swarm-reopen-ceilings">
          <label className="field">
            <span className="label">Budget</span>
            <input
              className="input"
              inputMode="decimal"
              value={budget}
              placeholder="No budget"
              onChange={(e) => setBudget(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="label">Time limit, in minutes</span>
            <input
              className="input"
              inputMode="numeric"
              value={timeLimit}
              placeholder="No limit"
              onChange={(e) => setTimeLimit(e.target.value)}
            />
          </label>
        </div>

        {refusal && (
          <p className="swarm-reopen-refusal" role="status">
            {refusal}
          </p>
        )}

        <section className="swarm-reopen-effect">
          <span className="label">What reopening does</span>
          <ul className="swarm-reopen-list">
            {reopenEffectLines(swarm, pullRequests, landed).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </section>
      </div>
    </Modal>
  );
}

/** A function, because the dialog's portal hides it from rendering tests. */
export function reopenEffectLines(
  swarm: Pick<Swarm, "branchName">,
  pullRequests: SwarmPullRequest[],
  landed: number,
): string[] {
  return [
    swarm.branchName
      ? `The work carries on ${swarm.branchName}, so nothing here starts a second branch.`
      : "The work carries on the swarm's own branch, so nothing here starts a second branch.",
    pullRequests.length === 0
      ? "This swarm has opened no pull request yet. The one it opens when the follow up finishes is its first."
      : pullRequests.length === 1
        ? `Pull request ${pullRequestLabel(pullRequests[0]!)} is updated when the follow up finishes, rather than a second one being opened.`
        : `The ${pullRequests.length} pull requests it already opened (${pullRequests.map(pullRequestLabel).join(", ")}) are updated when the follow up finishes, rather than a second set being opened.`,
    landed === 0
      ? "Nothing has been merged through the merge queue yet, so the follow up starts from whatever is on the branch."
      : `The ${landed} committed ${landed === 1 ? "task stays" : "tasks stay"} committed. A follow up adds work, it does not take any back.`,
  ];
}

/** Why this reopen would start nothing: the server's two checks, or null. */
export function ceilingRefusal(
  swarm: Pick<Swarm, "status" | "budgetUsd" | "timeLimitMin">,
  spentUsd: number,
  budgetUsd: number | null,
  timeLimitMin: number | null,
): string | null {
  if (budgetUsd !== null && (!Number.isFinite(budgetUsd) || budgetUsd < 0)) {
    return "The budget has to be a number of dollars, or empty for no budget.";
  }
  if (timeLimitMin !== null && (!Number.isInteger(timeLimitMin) || timeLimitMin < 1)) {
    return "The time limit has to be a whole number of minutes, or empty for no limit.";
  }
  if (budgetUsd !== null && spentUsd >= budgetUsd) {
    return `This swarm has already spent ${formatUsd(spentUsd)}, so a follow up under a ${formatUsd(budgetUsd)} budget would start nothing. Raise the budget.`;
  }
  /*
   * The clock counts every minute since the swarm's first agent, paused ones
   * included, so a timed out swarm reopened on the same limit times out again
   * at once.
   */
  if (swarm.status === "timed_out" && swarm.timeLimitMin !== null) {
    if (timeLimitMin !== null && timeLimitMin <= swarm.timeLimitMin) {
      return `This swarm ran past its ${swarm.timeLimitMin} minute limit, and the limit counts every minute since its first agent. Raise it, or clear it.`;
    }
  }
  return null;
}

function pullRequestLabel(pr: SwarmPullRequest): string {
  return `${pr.repoUrl.split("/").slice(-2).join("/")} #${pr.number}`;
}
