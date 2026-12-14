/** Said when a project has no checkout; it names Repositories, in the top bar. */
export const REPOSITORY_SETUP_MESSAGE =
  "This project has no repositories, so agents cannot run. Open Repositories in the top bar and add one.";

export const REPOSITORY_SETUP_ACTION = "Add a repository";

/** True only for a list read and found empty; null (pending, failed) is unknown. */
export function repositoriesMissing(
  repos: readonly { id: string }[] | null,
  loadFailed: boolean,
): boolean {
  return repos !== null && repos.length === 0 && !loadFailed;
}
