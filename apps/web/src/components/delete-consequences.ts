import type { AgentRun, Feature, FeaturePullRequest } from "@bento/api-client";
import { isSpendRun } from "@bento/core";

/** What a delete takes and leaves, built from clauses so every claim is true. */
export function deleteConsequences(
  feature: Pick<Feature, "branchName">,
  runs: AgentRun[],
  pullRequests: Pick<FeaturePullRequest, "number">[],
): string {
  if (runs.length === 0) {
    return "Nothing has run on this card, so nothing else goes with it. It leaves the board for everyone in this organization. There is no undo.";
  }

  const finished = runs.filter(isSpendRun);
  const measured = finished.filter((r) => r.costUsd !== null && r.costUsd !== undefined);
  const total = measured.reduce((sum, r) => sum + Number(r.costUsd), 0);

  const going =
    runs.length === 1
      ? "Its single run goes with it, transcript and recorded spend included"
      : `Its ${runs.length} runs go with it, transcripts and recorded spend included`;

  const sentences = [
    // Most tools print no cost at all, and naming a figure that is
    // really a floor would be worse than naming none.
    measured.length > 0 ? `${going}, so this project's spend drops by $${total.toFixed(2)}.` : `${going}.`,
  ];
  if (feature.branchName) {
    sentences.push(`The branch ${feature.branchName} is left alone, and any pull request stays open.`);
  }
  if (pullRequests.length === 1) {
    sentences.push(
      `Bento stops tracking pull request #${pullRequests[0]!.number}. It stays open on GitHub, where you can merge or close it yourself.`,
    );
  } else if (pullRequests.length > 1) {
    // A card spanning two repositories has one in each, and naming
    // only the first would leave the other quietly untracked.
    sentences.push(
      `Bento stops tracking pull requests ${pullRequests.map((pr) => `#${pr.number}`).join(", ")}. They stay open on GitHub, where you can merge or close them yourself.`,
    );
  }
  sentences.push("Its sandbox is thrown away, and there is no undo.");
  return sentences.join(" ");
}
