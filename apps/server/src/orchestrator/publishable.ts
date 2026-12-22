import type { repositories } from "@bento/db";
import type { PreparedRepository, SandboxDriver, SandboxHandle } from "@bento/sandbox";
import type { PublishableRepository } from "./publish.js";

/** A host driver publishes its worktrees; a clone driver exports bundles. */
export function publishableRepositories(target: {
  repoRows: (typeof repositories.$inferSelect)[];
  prepared: PreparedRepository[];
  handle: SandboxHandle;
  driver: Pick<SandboxDriver, "exportRepository">;
}): PublishableRepository[] {
  const { repoRows, prepared, handle, driver } = target;
  return repoRows.map((row) => {
    const preparedRepo = prepared.find((p) => p.name === row.name);
    const githubRepoId = row.githubRepoId ? Number(row.githubRepoId) : undefined;
    return {
      id: row.id,
      name: row.name,
      repoUrl: row.repoUrl,
      githubRepoId: Number.isSafeInteger(githubRepoId) ? githubRepoId! : null,
      defaultBranch: row.defaultBranch,
      ...(preparedRepo?.worktreePath ? { worktreePath: preparedRepo.worktreePath } : {}),
      ...(driver.exportRepository
        ? { exportBundle: () => driver.exportRepository!(handle, row.name, row.defaultBranch) }
        : {}),
    };
  });
}
