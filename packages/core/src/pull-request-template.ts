/** What a pull request's description asks for when the team has not written its own. */
export const DEFAULT_PULL_REQUEST_TEMPLATE = [
  "## What changes does this PR add?",
  "",
  "## How did we implement the changes?",
  "",
  "## How can we test the changes?",
  "",
].join("\n");

export const PULL_REQUEST_TEMPLATE_MAX_CHARS = 10_000;

/** Where an agent leaves its pull request description, in the workspace beside the checkouts. */
export const WORKSPACE_PULL_REQUEST_FILE = "pull-request.md";

/** The template to store: null when it is empty or Bento's default, so a later default reaches it. */
export function storedPullRequestTemplate(input: string | null | undefined): string | null {
  const trimmed = input?.trim() ?? "";
  if (!trimmed || trimmed === DEFAULT_PULL_REQUEST_TEMPLATE.trim()) return null;
  return trimmed;
}
