import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { featurePullRequests, features, swarmPullRequests, swarmTasks, swarms } from "@bento/db";
import { STAGE_ARTIFACT_DIR } from "@bento/core";
import { parseRepoUrl, type GitHubPublisher } from "@bento/github";
import type { RepositoryBundle } from "@bento/sandbox";
import type { Db } from "@bento/db";
import { viewsAsMarkdown } from "../views/check.js";

const run = promisify(execFile);

export function isAncestryPublishFailure(reason: string): boolean {
  return /merge-base.*--is-ancestor/i.test(reason);
}

/** The fork point between the default branch and HEAD, used as the bundle base. */
export async function resolvePublishBaseSha(repoPath: string, defaultBranch: string): Promise<string> {
  const baseRef = await resolveDefaultBranchRef(repoPath, defaultBranch);
  try {
    const { stdout } = await run("git", ["-C", repoPath, "merge-base", baseRef, "HEAD"]);
    const sha = stdout.trim();
    if (sha) return sha;
  } catch {
    // Histories with no merge-base fall back to the branch tip.
  }
  const { stdout } = await run("git", ["-C", repoPath, "rev-parse", `${baseRef}^{commit}`]);
  return stdout.trim();
}

async function resolveDefaultBranchRef(repoPath: string, defaultBranch: string): Promise<string> {
  try {
    await run("git", ["-C", repoPath, "rev-parse", "--verify", `${defaultBranch}^{commit}`]);
    return defaultBranch;
  } catch {
    return `origin/${defaultBranch}`;
  }
}

/**
 * Answers git's credential prompt from the environment. The token must never
 * be in argv, which any process can read.
 */
const CREDENTIAL_HELPER = '!f() { echo username=x-access-token; echo "password=$BENTO_PUSH_TOKEN"; }; f';

/** Branches this never pushes to: they are reached only through a pull request. */
const PROTECTED_BRANCHES = new Set(["main", "master", "trunk", "develop"]);

export interface PublishableRepository {
  /** Null once the repository has been removed from the project. */
  id: string | null;
  name: string;
  repoUrl: string | null;
  githubRepoId?: number | null;
  defaultBranch: string;
  worktreePath?: string;
  bundle?: RepositoryBundle | null;
  exportBundle?: () => Promise<RepositoryBundle | null>;
}

export interface PublishedPullRequest {
  name: string;
  repoUrl: string;
  prNumber: number;
  url: string;
  /** True when opened as a draft because the branch could not be rebased cleanly. */
  draft?: boolean;
}

/**
 * Downloads a private repository on the trusted host and strips credentials.
 * Returns the branch actually cloned, which falls back to the remote's
 * default when the stored one is gone.
 */
export async function createRepositorySeed(
  publisher: GitHubPublisher,
  repoUrl: string,
  githubRepoId: number | undefined,
  baseBranch: string,
): Promise<{ bundle: Buffer; baseBranch: string }> {
  const parsed = parseRepoUrl(repoUrl);
  if (!parsed) throw new Error(`not a GitHub remote: ${repoUrl}`);
  const remote = `https://github.com/${parsed.owner}/${parsed.repo}.git`;
  const token = await publisher.pushToken(githubRepoId);
  const root = await mkdtemp(path.join(tmpdir(), "bento-seed-"));
  const checkout = path.join(root, "checkout");
  const home = path.join(root, "home");
  const bundlePath = path.join(root, "repository.bundle");
  await mkdir(home);
  const env = trustedGitEnv(home, token);
  try {
    const resolvedBranch = await cloneBaseBranch({
      remote,
      label: `${parsed.owner}/${parsed.repo}`,
      baseBranch,
      checkout,
      env,
      fallbackToDefaultBranch: true,
    });
    await run("git", ["-C", checkout, "bundle", "create", bundlePath, `refs/heads/${resolvedBranch}`], { env });
    return { bundle: await readFile(bundlePath), baseBranch: resolvedBranch };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/**
 * Where a host driver's branch is read from: its worktree, or the
 * repository's branch once the worktree is gone. Throws on a failed read.
 */
export function hostBranchSource(
  worktreePath: string,
  repo: { localPath: string | null; defaultBranch: string },
  branch: string,
): Pick<PublishableRepository, "worktreePath" | "exportBundle"> {
  if (existsSync(worktreePath) || !repo.localPath) return { worktreePath };
  const localPath = repo.localPath;
  return { exportBundle: () => bundleFromBranch(localPath, branch, repo.defaultBranch) };
}

async function bundleFromBranch(repoPath: string, branch: string, defaultBranch: string): Promise<RepositoryBundle | null> {
  const { stdout: headOut } = await run("git", ["-C", repoPath, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
  const headSha = headOut.trim();
  const base = await resolveDefaultBranchRef(repoPath, defaultBranch);
  const { stdout: baseOut } = await run("git", ["-C", repoPath, "merge-base", base, headSha]);
  const baseSha = baseOut.trim();
  if (baseSha === headSha) return null;
  // The push fetches HEAD from the bundle, so the bundle is cut from a
  // detached worktree where HEAD is the branch.
  const dir = await mkdtemp(path.join(tmpdir(), "bento-export-"));
  const checkout = path.join(dir, "checkout");
  const file = path.join(dir, "changes.bundle");
  try {
    await run("git", ["-C", repoPath, "worktree", "add", "--quiet", "--detach", "--no-checkout", checkout, headSha]);
    await run("git", ["-C", checkout, "bundle", "create", file, "HEAD", `^${baseSha}`]);
    return { baseSha, headSha, data: await readFile(file) };
  } finally {
    await run("git", ["-C", repoPath, "worktree", "remove", "--force", checkout]).catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
}

/** Exports committed work without reading any remote or credential config. */
async function bundleFromWorktree(worktreePath: string, defaultBranch: string): Promise<RepositoryBundle | null> {
  try {
    const baseSha = await resolvePublishBaseSha(worktreePath, defaultBranch);
    const { stdout: headOut } = await run("git", ["-C", worktreePath, "rev-parse", "HEAD^{commit}"]);
    const headSha = headOut.trim();
    if (baseSha === headSha) return null;
    const dir = await mkdtemp(path.join(tmpdir(), "bento-export-"));
    const file = path.join(dir, "changes.bundle");
    try {
      await run("git", ["-C", worktreePath, "bundle", "create", file, "HEAD", `^${baseSha}`]);
      return { baseSha, headSha, data: await readFile(file) };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } catch {
    return null;
  }
}

/**
 * Pushes the feature branch and opens a pull request in every repository the
 * agent committed in. The server pushes, never the agent: a push credential
 * must not enter a sandbox. Failures are returned, not thrown.
 */
/**
 * `notesOnly` names repositories whose branch changed only stage write-ups,
 * so nothing was pushed.
 */
export interface PublishOutcome {
  published: PublishedPullRequest[];
  failures: { name: string; reason: string }[];
  notesOnly: string[];
}

/**
 * The commit Bento last pushed to a card's branch, the lease every push
 * holds. From `features.pushed_heads`, else the pull request row.
 */
export async function featureBranchLease(db: Db, featureId: string, branch: string, repoUrl: string): Promise<string | null> {
  const [feature] = await db
    .select({ pushedHeads: features.pushedHeads })
    .from(features)
    .where(eq(features.id, featureId))
    .limit(1);
  const pushed = feature?.pushedHeads?.[branch]?.[repoUrl];
  if (pushed) return pushed;
  const [known] = await db
    .select({ headSha: featurePullRequests.headSha })
    .from(featurePullRequests)
    .where(
      and(
        eq(featurePullRequests.featureId, featureId),
        eq(featurePullRequests.repoUrl, repoUrl),
        // This branch's lease, not the card's: a card that merged one branch
        // and started another has a row for each.
        eq(featurePullRequests.branch, branch),
      ),
    )
    .limit(1);
  return known?.headSha ?? null;
}

export async function recordFeaturePush(
  db: Db,
  featureId: string,
  branch: string,
  repoUrl: string,
  headSha: string,
): Promise<void> {
  await db
    .update(features)
    .set({
      pushedHeads: sql`${features.pushedHeads} || jsonb_build_object(${branch}::text, coalesce(${features.pushedHeads}->${branch}::text, '{}'::jsonb) || jsonb_build_object(${repoUrl}::text, ${headSha}::text))`,
    })
    .where(eq(features.id, featureId));
}

/**
 * What a card's pull request says when it opens: the team's template, for a
 * person to fill in, until an agent's own description replaces it.
 */
export function defaultFeaturePullRequestBody(title: string, template: string | null, draft: boolean): string {
  const lines = [`Opened by Bento for "${title}".`];
  if (draft) {
    lines.push(
      "",
      "This pull request is a draft because the branch could not be rebased onto the base branch automatically. It may have merge conflicts until the branch is rebased.",
    );
  }
  return template?.trim() ? `${template.trim()}\n\n---\n\n${lines.join("\n")}` : lines.join("\n");
}

/** A branch pushed again after its pull request closed gets a new one, which is open. */
const STATE_UNLESS_SAME_NUMBER = sql`case when ${featurePullRequests.number} = excluded.number then ${featurePullRequests.state} else 'open' end`;

/** Why a branch whose pull request merged is not published again. */
export function mergedPullRequestRefusal(number: number): string {
  return `pull request #${number} was already merged, so there is nothing to update. Changes made in the next run on this card go on a new branch from the base, which gets its own pull request; commits made here since the merge stay on this branch and have to be carried over.`;
}

const MERGED_READ_TIMEOUT_MS = 8000;

/**
 * The branch's recorded pull requests that merged, as numbers by repository
 * URL. GitHub is asked, because the stored state is only as fresh as the last
 * read; an unreadable one falls back to the stored state.
 */
async function mergedPullRequests(
  db: Db,
  publisher: GitHubPublisher,
  featureId: string,
  branch: string,
): Promise<Map<string, number>> {
  const rows = await db
    .select({ repoUrl: featurePullRequests.repoUrl, number: featurePullRequests.number, state: featurePullRequests.state })
    .from(featurePullRequests)
    .where(and(eq(featurePullRequests.featureId, featureId), eq(featurePullRequests.branch, branch)));
  const merged = new Map<string, number>();
  await Promise.all(
    rows.map(async (row) => {
      const parsed = parseRepoUrl(row.repoUrl);
      let state = row.state;
      if (parsed) {
        let timer: NodeJS.Timeout | undefined;
        try {
          const details = await Promise.race([
            publisher.getPullRequest({ owner: parsed.owner, repo: parsed.repo, prNumber: row.number }),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error("timed out")), MERGED_READ_TIMEOUT_MS);
            }),
          ]);
          state = details.merged ? "merged" : details.state;
        } catch {
          // The stored state stands.
        } finally {
          clearTimeout(timer);
        }
      }
      if (state !== "merged") return;
      merged.set(row.repoUrl, row.number);
      // Recorded, so the sweep that finishes a merged session sees it without a console's read.
      if (row.state !== "merged") {
        await db
          .update(featurePullRequests)
          .set({ state: "merged", checks: null, mergeable: null, stateCheckedAt: new Date(), updatedAt: new Date() })
          .where(
            and(
              eq(featurePullRequests.featureId, featureId),
              eq(featurePullRequests.branch, branch),
              eq(featurePullRequests.repoUrl, row.repoUrl),
              eq(featurePullRequests.number, row.number),
            ),
          )
          .catch(() => {});
      }
    }),
  );
  return merged;
}

export async function publishFeatureBranches(
  db: Db,
  publisher: GitHubPublisher,
  args: {
    featureId: string;
    featureTitle: string;
    branch: string;
    repositories: PublishableRepository[];
    /** The team's description template, shown until an agent's description replaces it. */
    template?: string | null;
  },
  options: {
    remoteUrl?: (owner: string, repo: string) => string;
    /** Whether Bento's stage write-ups ride along. Off by default. */
    includeStageNotes?: boolean;
    /** Push and open a draft even when the bundle base is not an ancestor of HEAD. */
    draft?: boolean;
    /** Only these repository names are published. */
    onlyRepositories?: string[];
  } = {},
): Promise<PublishOutcome> {
  const merged = await mergedPullRequests(db, publisher, args.featureId, args.branch);
  // A merged branch takes no push: GitHub has no open pull request for it,
  // so ensurePullRequest would open a second one for the same commits.
  const skipped = new Map(
    args.repositories.flatMap((repo) => {
      const number = repo.repoUrl ? merged.get(repo.repoUrl) : undefined;
      return number === undefined ? [] : [[repo.name, number] as const];
    }),
  );
  const result = await publishBranches(publisher, {
    branch: args.branch,
    title: args.featureTitle,
    body: defaultFeaturePullRequestBody(args.featureTitle, args.template ?? null, options.draft === true),
    repositories: args.repositories.filter((repo) => !skipped.has(repo.name)),
    protectedBranchRefusal: (branch) =>
      `the card's branch is named ${branch}, which is a protected branch. Rename the feature branch, then run again.`,
    ...options,
    /**
     * The lease is the commit Bento last pushed, so anyone else's commit
     * fails the push. Null falls back to the tip read at push time.
     */
    lease: (repo) => featureBranchLease(db, args.featureId, args.branch, repo.repoUrl),
    pushed: (repo, headSha) => recordFeaturePush(db, args.featureId, args.branch, repo.repoUrl, headSha),
    record: async (repo, pr) => {
      await db
        .insert(featurePullRequests)
        .values({
          featureId: args.featureId,
          repositoryId: repo.id,
          repoUrl: repo.repoUrl,
          branch: args.branch,
          number: pr.prNumber,
          url: pr.url,
          headSha: pr.headSha,
        })
        .onConflictDoUpdate({
          target: [featurePullRequests.featureId, featurePullRequests.repoUrl, featurePullRequests.branch],
          set: { number: pr.prNumber, url: pr.url, headSha: pr.headSha, state: STATE_UNLESS_SAME_NUMBER, updatedAt: new Date() },
        });
    },
  });

  const only = options.onlyRepositories ? new Set(options.onlyRepositories) : null;
  for (const [name, number] of skipped) {
    if (only && !only.has(name)) continue;
    result.failures.push({ name, reason: mergedPullRequestRefusal(number) });
  }

  // The feature's own pr_number mirrors the first repository's.
  const first = result.published[0];
  if (first) {
    await db.update(features).set({ prNumber: first.prNumber }).where(eq(features.id, args.featureId));
  }

  return result;
}

/**
 * Pushes a swarm's branch and opens one pull request per repository, as for a
 * card. The row keeps the pushed head as the next lease.
 */
export async function publishSwarmBranches(
  db: Db,
  publisher: GitHubPublisher,
  args: {
    swarmId: string;
    title: string;
    body: string;
    branch: string;
    repositories: PublishableRepository[];
    draft?: boolean;
  },
  options: {
    remoteUrl?: (owner: string, repo: string) => string;
    includeStageNotes?: boolean;
  } = {},
): Promise<PublishOutcome> {
  return publishBranches(publisher, {
    branch: args.branch,
    title: args.title,
    body: args.body,
    repositories: args.repositories,
    openAsDraft: args.draft === true,
    protectedBranchRefusal: (branch) =>
      `this swarm's branch is named ${branch}, which is a protected branch. Nothing was pushed.`,
    ...options,
    /*
     * The branch is also pushed after every landing, so the newer of that
     * push and the pull request's head is the lease.
     */
    lease: async (repo) => {
      const [swarm] = await db
        .select({ pushedHeads: swarms.pushedHeads })
        .from(swarms)
        .where(eq(swarms.id, args.swarmId))
        .limit(1);
      const pushed = swarm?.pushedHeads?.[repo.repoUrl];
      if (pushed) return pushed;
      const [known] = await db
        .select({ headSha: swarmPullRequests.headSha })
        .from(swarmPullRequests)
        .where(and(eq(swarmPullRequests.swarmId, args.swarmId), eq(swarmPullRequests.repoUrl, repo.repoUrl)))
        .limit(1);
      return known?.headSha ?? null;
    },
    pushed: (repo, headSha) => recordPushedHead(db, { swarmId: args.swarmId }, repo.repoUrl, headSha),
    record: async (repo, pr) => {
      await db
        .insert(swarmPullRequests)
        .values({
          swarmId: args.swarmId,
          repositoryId: repo.id,
          repoUrl: repo.repoUrl,
          number: pr.prNumber,
          url: pr.url,
          headSha: pr.headSha,
        })
        .onConflictDoUpdate({
          target: [swarmPullRequests.swarmId, swarmPullRequests.repoUrl],
          set: { number: pr.prNumber, url: pr.url, headSha: pr.headSha, updatedAt: new Date() },
        });
    },
  });
}

/**
 * Records the pushed commit as the next lease. Merged into the jsonb, so
 * concurrent writes do not erase each other.
 */
export async function recordPushedHead(
  db: Pick<Db, "update">,
  owner: { swarmId: string } | { taskId: string },
  repoUrl: string,
  headSha: string,
): Promise<void> {
  const entry = JSON.stringify({ [repoUrl]: headSha });
  if ("taskId" in owner) {
    await db
      .update(swarmTasks)
      .set({
        flags: sql`jsonb_set(coalesce(${swarmTasks.flags}, '{}'::jsonb), '{pushedHeads}', coalesce(${swarmTasks.flags}->'pushedHeads', '{}'::jsonb) || ${entry}::jsonb)`,
      })
      .where(eq(swarmTasks.id, owner.taskId));
    return;
  }
  await db
    .update(swarms)
    .set({ pushedHeads: sql`${swarms.pushedHeads} || ${entry}::jsonb`, branchPushedAt: sql`now()` })
    .where(eq(swarms.id, owner.swarmId));
}

export interface PushOutcome {
  pushed: { name: string; repoUrl: string; headSha: string }[];
  failures: { name: string; reason: string }[];
}

/**
 * One branch to GitHub, with no pull request. The push holds a lease against
 * the commit Bento last pushed, so a person's commits are refused, not
 * overwritten.
 */
export async function pushBranches(
  publisher: GitHubPublisher,
  plan: {
    branch: string;
    repositories: PublishableRepository[];
    lease: (repo: PublishableRemote) => Promise<string | null>;
    record: (repo: PublishableRemote, headSha: string) => Promise<void>;
    /** A commit inside the bundle to push instead of its head, per repository. */
    target?: (repo: PublishableRemote) => string | undefined;
    remoteUrl?: (owner: string, repo: string) => string;
    /** Keep the stage write-ups: on only for a copy a machine is restored from. */
    includeStageNotes?: boolean;
    /** For the reap: push nothing when the remote tip already contains this commit. */
    skipIfHeadContained?: boolean;
    /** Push nothing for a repository whose branch is already in its base branch on the remote. */
    skipIfInBase?: boolean;
  },
): Promise<PushOutcome> {
  const pushed: PushOutcome["pushed"] = [];
  const failures: PushOutcome["failures"] = [];
  if (PROTECTED_BRANCHES.has(plan.branch.toLowerCase())) {
    return { pushed, failures: [{ name: "any repository", reason: `${plan.branch} is a protected branch. Nothing was pushed.` }] };
  }
  for (const repo of plan.repositories) {
    // No remote is not a failure here: nothing asked for a pull request.
    if (!repo.repoUrl) continue;
    const remoteRepo: PublishableRemote = { ...repo, repoUrl: repo.repoUrl };
    const parsed = parseRepoUrl(repo.repoUrl);
    if (!parsed) continue;
    try {
      const bundle = repo.exportBundle
        ? await repo.exportBundle()
        : repo.bundle !== undefined
          ? repo.bundle
          : repo.worktreePath
            ? await bundleFromWorktree(repo.worktreePath, repo.defaultBranch)
            : null;
      if (!bundle) continue;
      const token = await publisher.pushToken(repo.githubRepoId ?? undefined);
      const remote = plan.remoteUrl?.(parsed.owner, parsed.repo) ?? `https://github.com/${parsed.owner}/${parsed.repo}.git`;
      const target = plan.target?.(remoteRepo);
      const head = await pushBundle(bundle, remote, repo.defaultBranch, plan.branch, token, {
        includeStageNotes: plan.includeStageNotes === true,
        label: `${parsed.owner}/${parsed.repo}`,
        expectedRemoteHead: await plan.lease(remoteRepo),
        skipIfHeadContained: plan.skipIfHeadContained === true,
        skipIfInBase: plan.skipIfInBase === true,
        ...(target ? { target } : {}),
      });
      if (head === null) continue;
      await plan.record(remoteRepo, head);
      pushed.push({ name: repo.name, repoUrl: repo.repoUrl, headSha: head });
    } catch (err) {
      failures.push({ name: repo.name, reason: reasonOf(err) });
    }
  }
  return { pushed, failures };
}

/**
 * Reads a pushed branch back from GitHub as a bundle, or null. `inBase`:
 * everything on it is already in the base branch. `selfContained` carries
 * every object, for a landing.
 */
export async function fetchRemoteBranchBundle(
  publisher: GitHubPublisher,
  repo: { repoUrl: string; githubRepoId?: number | null; defaultBranch: string },
  branch: string,
  options: { selfContained?: boolean; remoteUrl?: (owner: string, repo: string) => string } = {},
): Promise<(RepositoryBundle & { inBase: boolean }) | null> {
  const parsed = parseRepoUrl(repo.repoUrl);
  if (!parsed) return null;
  const remote = options.remoteUrl?.(parsed.owner, parsed.repo) ?? `https://github.com/${parsed.owner}/${parsed.repo}.git`;
  const token = await publisher.pushToken(repo.githubRepoId ?? undefined);
  const root = await mkdtemp(path.join(tmpdir(), "bento-restore-"));
  const checkout = path.join(root, "checkout");
  const home = path.join(root, "home");
  const bundlePath = path.join(root, "branch.bundle");
  await mkdir(home);
  const env = trustedGitEnv(home, token);
  try {
    const { stdout: listed } = await run("git", [...credentialArguments(), "ls-remote", remote, `refs/heads/${branch}`], { env });
    if (!listed.trim()) return null;
    await cloneBaseBranch({ remote, label: `${parsed.owner}/${parsed.repo}`, baseBranch: repo.defaultBranch, checkout, env, flags: ["--no-checkout"] });
    await run("git", ["-C", checkout, ...credentialArguments(), "fetch", "--no-tags", remote, `+refs/heads/${branch}:refs/heads/${branch}`], { env });
    const { stdout: headOut } = await run("git", ["-C", checkout, "rev-parse", `refs/heads/${branch}^{commit}`], { env });
    const headSha = headOut.trim();
    const { stdout: baseOut } = await run("git", ["-C", checkout, "merge-base", `origin/${repo.defaultBranch}`, headSha], { env });
    const baseSha = baseOut.trim();
    // A branch with nothing past the base would make `branch ^head`, an empty
    // bundle git refuses to write. Stopping at the head's parents carries the
    // one commit.
    const exclusions = options.selfContained
      ? []
      : baseSha === headSha
        ? (await run("git", ["-C", checkout, "rev-list", "--parents", "-n", "1", headSha], { env })).stdout.trim().split(/\s+/).slice(1)
        : [baseSha];
    await run(
      "git",
      ["-C", checkout, "bundle", "create", bundlePath, `refs/heads/${branch}`, ...exclusions.map((sha) => `^${sha}`)],
      { env },
    );
    return { baseSha, headSha, data: await readFile(bundlePath), inBase: baseSha === headSha };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

type PublishableRemote = PublishableRepository & { repoUrl: string };

/**
 * One branch, into every repository it has commits in, for cards and swarms.
 * Failures are returned, not thrown.
 */
async function publishBranches(
  publisher: GitHubPublisher,
  plan: {
    branch: string;
    title: string;
    body: string;
    repositories: PublishableRepository[];
    protectedBranchRefusal: (branch: string) => string;
    lease: (repo: PublishableRemote) => Promise<string | null>;
    /** Saves the pushed commit as the next lease before the pull request is asked for, which can fail. */
    pushed: (repo: PublishableRemote, headSha: string) => Promise<void>;
    record: (
      repo: PublishableRemote,
      pr: { prNumber: number; url: string; headSha: string },
    ) => Promise<void>;
    remoteUrl?: (owner: string, repo: string) => string;
    includeStageNotes?: boolean;
    draft?: boolean;
    /** Opens the pull request as a draft without the draft push's other allowances. */
    openAsDraft?: boolean;
    onlyRepositories?: string[];
  },
): Promise<PublishOutcome> {
  const published: PublishedPullRequest[] = [];
  const failures: { name: string; reason: string }[] = [];
  const notesOnly: string[] = [];

  // Refused for the whole batch: if the branch is the trunk, nothing of this
  // run reaches a remote.
  if (PROTECTED_BRANCHES.has(plan.branch.toLowerCase())) {
    // The transcript renders these as "Could not publish <name>: ...".
    return {
      published,
      failures: [{ name: "any repository", reason: plan.protectedBranchRefusal(plan.branch) }],
      notesOnly,
    };
  }

  const only = plan.onlyRepositories ? new Set(plan.onlyRepositories) : null;

  for (const repo of plan.repositories) {
    if (only && !only.has(repo.name)) continue;
    // Said out loud, not skipped: someone is waiting for a pull request that
    // would never appear.
    if (!repo.repoUrl) {
      failures.push({
        name: repo.name,
        reason:
          "its checkout has no GitHub remote, so there is nowhere to open the pull request. Add one with git remote add origin, then try again.",
      });
      continue;
    }
    const remoteRepo: PublishableRemote = { ...repo, repoUrl: repo.repoUrl };
    const parsed = parseRepoUrl(repo.repoUrl);
    if (!parsed) {
      failures.push({ name: repo.name, reason: `not a GitHub remote: ${repo.repoUrl}` });
      continue;
    }

    try {
      const bundle =
        repo.exportBundle
          ? await repo.exportBundle()
          : repo.bundle !== undefined
          ? repo.bundle
          : repo.worktreePath
            ? await bundleFromWorktree(repo.worktreePath, repo.defaultBranch)
            : null;
      // No commits means no pull request, silently. The caller speaks when
      // the whole batch came to nothing.
      if (!bundle) continue;

      const token = await publisher.pushToken(repo.githubRepoId ?? undefined);
      // The persisted URL is parsed only as an owner/repository identity. The
      // worktree's origin is never consulted, so an agent cannot redirect
      // this credential to a server it controls.
      const remote = plan.remoteUrl?.(parsed.owner, parsed.repo)
        ?? `https://github.com/${parsed.owner}/${parsed.repo}.git`;
      const expectedRemoteHead = await plan.lease(remoteRepo);
      const pushedHead = await pushBundle(bundle, remote, repo.defaultBranch, plan.branch, token, {
        includeStageNotes: plan.includeStageNotes === true,
        label: `${parsed.owner}/${parsed.repo}`,
        expectedRemoteHead,
        skipAncestryCheck: plan.draft === true,
      });
      if (pushedHead === null) {
        notesOnly.push(repo.name);
        continue;
      }
      await plan.pushed(remoteRepo, pushedHead);

      const pr = await publisher.ensurePullRequest({
        owner: parsed.owner,
        repo: parsed.repo,
        head: plan.branch,
        base: repo.defaultBranch,
        title: plan.title,
        body: viewsAsMarkdown(plan.body),
        draft: plan.draft === true || plan.openAsDraft === true,
      });

      await plan.record(remoteRepo, { prNumber: pr.prNumber, url: pr.url, headSha: pushedHead });

      published.push({
        name: repo.name,
        repoUrl: repo.repoUrl,
        prNumber: pr.prNumber,
        url: pr.url,
        ...(plan.draft ? { draft: true } : {}),
      });
    } catch (err) {
      failures.push({ name: repo.name, reason: reasonOf(err) });
    }
  }

  return { published, failures, notesOnly };
}

async function pushBundle(
  bundle: RepositoryBundle,
  remote: string,
  baseBranch: string,
  branch: string,
  token: string,
  options: {
    includeStageNotes: boolean;
    label: string;
    /** The commit Bento last pushed, the lease to hold. */
    expectedRemoteHead?: string | null;
    /** Skip the bundle-base ancestry check and push HEAD anyway. */
    skipAncestryCheck?: boolean;
    /** A commit inside the bundle to push instead of its head. */
    target?: string;
    /** Return the remote tip without pushing when it already contains the commit. */
    skipIfHeadContained?: boolean;
    /**
     * Return null without pushing when the remote's base branch already holds
     * the commit.
     */
    skipIfInBase?: boolean;
  },
): Promise<string | null> {
  const root = await mkdtemp(path.join(tmpdir(), "bento-publish-"));
  const checkout = path.join(root, "checkout");
  const home = path.join(root, "home");
  const bundlePath = path.join(root, "changes.bundle");
  await mkdir(home);
  await writeFile(bundlePath, bundle.data);
  const env = trustedGitEnv(home, token);
  const credentialArgs = credentialArguments();

  try {
    await cloneBaseBranch({
      remote,
      label: options.label,
      baseBranch,
      checkout,
      env,
      flags: ["--no-checkout"],
    });
    await run("git", ["-C", checkout, "bundle", "verify", bundlePath], { env });
    await run("git", ["-C", checkout, "fetch", bundlePath, "HEAD"], { env });
    const { stdout: fetched } = await run("git", ["-C", checkout, "rev-parse", "FETCH_HEAD^{commit}"], { env });
    if (fetched.trim() !== bundle.headSha) throw new Error("exported Git bundle head did not match the declared commit");
    if (!options.skipAncestryCheck) {
      await run("git", ["-C", checkout, "cat-file", "-e", `${bundle.baseSha}^{commit}`], { env });
      await run("git", ["-C", checkout, "merge-base", "--is-ancestor", bundle.baseSha, bundle.headSha], { env });
    }

    const tip = options.target ?? bundle.headSha;
    if (options.target) {
      await run("git", ["-C", checkout, "merge-base", "--is-ancestor", options.target, bundle.headSha], { env });
    }

    let leaseTipFetched = false;
    const fetchLeaseTip = async () => {
      if (leaseTipFetched) return;
      await run(
        "git",
        [
          "-C",
          checkout,
          ...credentialArgs,
          "fetch",
          "--no-tags",
          remote,
          `+refs/heads/${branch}:refs/bento-lease/${branch}`,
        ],
        { env },
      );
      leaseTipFetched = true;
    };
    const contains = (ancestor: string, descendant: string) =>
      commitIsAncestor(checkout, ancestor, descendant, env, fetchLeaseTip);
    /**
     * The machine's commit already on the remote, even as the parent of a
     * notes commit, means the save is done.
     */
    const alreadyPushed = async (actual: string): Promise<string | null> => {
      if (!options.skipIfHeadContained || !actual) return null;
      if (await contains(tip, actual)) return actual;
      return null;
    };
    if (options.skipIfHeadContained) {
      const held = await alreadyPushed(await listedRemoteHead(remote, branch, credentialArgs, env));
      if (held) return held;
    }

    const head = options.includeStageNotes
      ? tip
      : await withoutStageNotes(checkout, tip, path.join(root, "strip.index"), env);
    // A stage that only wrote its notes leaves a branch that, with the notes
    // stripped, is the base again. It is held back, since pushing would open
    // a pull request with no files changed.
    if (head !== tip && (await sameTreeAsForkPoint(checkout, head, env))) return null;
    if (options.skipIfInBase) {
      const { stdout: baseTip } = await run("git", ["-C", checkout, "rev-parse", "HEAD^{commit}"], { env });
      if (await contains(head, baseTip.trim())) return null;
    }

    /**
     * A tip that differs from the lease means someone else pushed. The tip
     * can also move between the list and the update ("stale info", or
     * GitHub's "reference already exists"), so it is read again and judged by
     * leaseDecision.
     */
    const decide = (actual: string, attempt: number) =>
      leaseDecision({ actual, head, recorded: options.expectedRemoteHead, attempt, contains });

    let raced: string | null = null;
    for (let attempt = 0; attempt <= LEASE_RACE_RETRIES; attempt++) {
      if (attempt > 0) await sleep(LEASE_RACE_PAUSE_MS);
      const actual = await listedRemoteHead(remote, branch, credentialArgs, env);
      const held = await alreadyPushed(actual);
      if (held) return held;
      const decision = await decide(actual, attempt);
      if (decision === "saved") return head;
      if (decision === "moved") throw new Error(branchMovedMessage(branch));
      try {
        await run(
          "git",
          [
            "-C",
            checkout,
            ...credentialArgs,
            "push",
            `--force-with-lease=refs/heads/${branch}:${actual}`,
            remote,
            `${head}:refs/heads/${branch}`,
          ],
          { env },
        );
        return head;
      } catch (err) {
        const text = gitFailureText(err);
        const conflict = refNameConflict(text, branch);
        if (conflict) throw new Error(conflict);
        if (!leaseRejected(text) || attempt === LEASE_RACE_RETRIES) {
          if (leaseRejected(text)) {
            const now = await listedRemoteHead(remote, branch, credentialArgs, env);
            const heldNow = await alreadyPushed(now);
            if (heldNow) return heldNow;
            const settled = await decide(now, attempt + 1);
            if (settled === "saved") return head;
            if (settled === "moved") throw new Error(branchMovedMessage(branch));
            throw new Error(
              `the push of ${branch} was rejected because the branch changed while it was being pushed, and retrying did not clear it. ${leaseRejectionDetail(text)}`,
            );
          }
          throw err;
        }
        raced = text;
      }
    }
    throw new Error(raced ?? `the push of ${branch} did not finish`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** How many times a lease rejection is pushed again. */
const LEASE_RACE_RETRIES = 2;

/** So two retries do not read the ref in the same instant. */
const LEASE_RACE_PAUSE_MS = 50;

function branchMovedMessage(branch: string): string {
  return `the branch moved on GitHub since Bento last pushed it (someone pushed commits to ${branch}). Pull those commits into this branch, or push manually, then try again.`;
}

async function listedRemoteHead(
  remote: string,
  branch: string,
  credentialArgs: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await run("git", [...credentialArgs, "ls-remote", remote, `refs/heads/${branch}`], { env });
  const want = `refs/heads/${branch}`;
  for (const line of stdout.split("\n")) {
    const match = /^([0-9a-f]{40,64})\s+(\S+)/i.exec(line.trim());
    if (match?.[2] === want) return match[1]!;
  }
  return "";
}

/**
 * Whether `ancestor` is in `descendant`. Unknown is not contained: a push
 * must not delete commits it cannot read.
 */
async function commitIsAncestor(
  checkout: string,
  ancestor: string,
  descendant: string,
  env: NodeJS.ProcessEnv,
  fetchTip: () => Promise<void>,
): Promise<boolean> {
  if (!ancestor || ancestor === descendant) return true;
  if (!/^[0-9a-f]{40,64}$/i.test(ancestor)) return false;
  const present = async () => {
    try {
      await run("git", ["-C", checkout, "cat-file", "-e", `${ancestor}^{commit}`], { env });
      return true;
    } catch {
      return false;
    }
  };
  if (!(await present())) {
    try {
      await fetchTip();
    } catch {
      return false;
    }
    if (!(await present())) return false;
  }
  try {
    await run("git", ["-C", checkout, "merge-base", "--is-ancestor", ancestor, descendant], { env });
    return true;
  } catch {
    return false;
  }
}

/**
 * What to do with the tip the remote lists. A tip that disagrees with the
 * lease is taken only when the commit being saved contains it and it descends
 * from the lease (the agent pushed its own branch), so nothing is deleted.
 * The saved commit already on the branch means done.
 */
async function leaseDecision(input: {
  actual: string;
  head: string;
  recorded: string | null | undefined;
  attempt: number;
  contains: (ancestor: string, descendant: string) => Promise<boolean>;
}): Promise<"push" | "saved" | "moved"> {
  const { actual, head, recorded, attempt, contains } = input;
  if (actual && actual === head) return "saved";
  if (attempt === 0) {
    if (!recorded || !actual || actual === recorded) return "push";
    // The agent pushed its own branch: the tip is inside this push and on top
    // of what Bento recorded, so updating loses nothing.
    if ((await contains(actual, head)) && (await contains(recorded, actual))) return "push";
    return "moved";
  }
  if (!actual) return "push";
  if (recorded && actual === recorded) return "push";
  if ((await contains(actual, head)) && (!recorded || (await contains(recorded, actual)))) return "push";
  return "moved";
}

/**
 * A create that found the ref there: GitHub's "reference already exists" or
 * git's "stale info".
 */
function leaseRejected(text: string): boolean {
  if (/exists; cannot create/.test(text)) return false;
  return /reference already exists|\(stale info\)/i.test(text);
}

function leaseRejectionDetail(text: string): string {
  const line = text
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => /cannot lock ref|reference already exists|\(stale info\)/i.test(entry));
  return line || text.trim();
}

/**
 * A branch and a folder of branches cannot share a path. A retry reports the
 * same line.
 */
function refNameConflict(text: string, branch: string): string | null {
  if (!/exists; cannot create/.test(text)) return null;
  const blocking = text.match(/'([^']+)' exists; cannot create/)?.[1];
  const where = blocking ? `${blocking} is already a branch` : "another branch already uses that path";
  return `GitHub cannot create ${branch} because ${where}. A branch and a folder of branches cannot share that name. Rename one of them, then try again.`;
}

/**
 * Whether `head` changes nothing relative to its fork point from the base.
 * Unknown reads as a change.
 */
async function sameTreeAsForkPoint(checkout: string, head: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const { stdout: forkPoint } = await run("git", ["-C", checkout, "merge-base", "HEAD", head], { env });
    const { stdout: forkTree } = await run("git", ["-C", checkout, "rev-parse", `${forkPoint.trim()}^{tree}`], { env });
    const { stdout: headTree } = await run("git", ["-C", checkout, "rev-parse", `${head}^{tree}`], { env });
    return forkTree.trim() === headTree.trim();
  } catch {
    return false;
  }
}

/**
 * The commit to push: the agent's work plus a commit removing the stage
 * write-ups. The original commit when there are none.
 */
async function withoutStageNotes(
  checkout: string,
  headSha: string,
  indexFile: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  // Its own index file: the clone is --no-checkout, and the staged state must
  // not be disturbed.
  const stripEnv = { ...env, GIT_INDEX_FILE: indexFile };
  const git = (...args: string[]) => run("git", ["-C", checkout, ...args], { env: stripEnv });

  await git("read-tree", headSha);
  await git("rm", "-r", "--cached", "--ignore-unmatch", "-q", "--", STAGE_ARTIFACT_DIR);
  const { stdout: stripped } = await git("write-tree");
  const { stdout: original } = await git("rev-parse", `${headSha}^{tree}`);
  if (stripped.trim() === original.trim()) return headSha;

  const { stdout: commit } = await run(
    "git",
    [
      "-C",
      checkout,
      // The clone has no gitconfig, so the identity is stated.
      "-c",
      "user.name=Bento",
      "-c",
      "user.email=no-reply@usebento.ai",
      "commit-tree",
      stripped.trim(),
      "-p",
      headSha,
      "-m",
      `Remove Bento stage notes from the pull request\n\nThe write-ups under ${STAGE_ARTIFACT_DIR}/ stay on the branch, where each stage reads the last one's output. Turn this off under Settings, GitHub to include them here as well.`,
    ],
    { env: stripEnv },
  );
  return commit.trim();
}

/**
 * Clones the base branch and returns the branch it took. Only
 * `fallbackToDefaultBranch` lets a missing stored branch fall back to the
 * remote's default. A refused clone gets a plain sentence, never execFile's
 * message, whose argv carries the credential helper.
 */
/** Wait before a clone GitHub refused is asked once more. */
export const CLONE_ACCESS_RETRY_MS = 2_000;

export async function cloneBaseBranch(args: {
  remote: string;
  label: string;
  baseBranch: string;
  checkout: string;
  env: NodeJS.ProcessEnv;
  flags?: string[];
  /** Clone the remote's default branch when the stored one is gone. */
  fallbackToDefaultBranch?: boolean;
}): Promise<string> {
  const cloneBranch = (branch: string) =>
    run(
      "git",
      [
        ...credentialArguments(),
        "clone",
        ...(args.flags ?? []),
        "--single-branch",
        "--branch",
        branch,
        args.remote,
        args.checkout,
      ],
      { env: args.env },
    );
  try {
    try {
      await cloneBranch(args.baseBranch);
    } catch (first) {
      /*
       * GitHub sometimes answers "not found" for a repository it served a
       * moment before, so the clone is asked once more.
       */
      if (!inaccessibleCloneExplanation(args.label, args.remote, first)) throw first;
      await rm(args.checkout, { recursive: true, force: true }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, CLONE_ACCESS_RETRY_MS));
      await cloneBranch(args.baseBranch);
    }
    return args.baseBranch;
  } catch (err) {
    const access = inaccessibleCloneExplanation(args.label, args.remote, err);
    if (access) throw new Error(access, { cause: cloneFailureCause(err) });
    if (!missingBranchFailure(err)) throw err;
    if (args.fallbackToDefaultBranch) {
      const fallback = await remoteDefaultBranch(args.remote, args.env);
      if (fallback && fallback !== args.baseBranch) {
        await cloneBranch(fallback);
        return fallback;
      }
    }
    // Chained, so git's line reaches the log and exception capture but not
    // the person.
    throw new Error(
      `${args.label} has no branch named ${args.baseBranch}. ` +
        "A repository with no commits yet has no branches at all, so push a first commit. " +
        "If its default branch was renamed after the repository was connected, remove the " +
        "repository under Repositories and add it again to pick up the new name.",
      { cause: err },
    );
  }
}

/** The remote's default branch, or null (an empty repository has an unborn HEAD). */
async function remoteDefaultBranch(remote: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  try {
    const { stdout } = await run(
      "git",
      [...credentialArguments(), "ls-remote", "--symref", remote, "HEAD"],
      { env },
    );
    const match = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(stdout);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Whether a clone failed for want of the branch, from stderr or the message. */
function missingBranchFailure(err: unknown): boolean {
  return /Remote branch .+ not found in upstream/i.test(gitFailureText(err));
}

/** The sentence for a clone the remote hid or refused. Null for every other failure. */
export function inaccessibleCloneExplanation(label: string, remote: string, err: unknown): string | null {
  const text = gitFailureText(err);
  if (/Remote branch .+ not found in upstream/i.test(text)) return null;
  const github = /github\.com/i.test(remote);
  if (repositoryNotFound(text)) {
    if (!github) {
      return (
        `${label} could not be cloned from ${remote}. The remote says the repository was not found. ` +
        "Check the URL and its access under Settings, Repositories, then run again."
      );
    }
    return (
      `${label} could not be cloned. GitHub says the repository was not found. ` +
      "That is also what GitHub says when this organization's GitHub connection cannot see a private repository, " +
      "and when the repository was renamed or deleted. Check it under Settings, Repositories. " +
      "Then save a GitHub token under Settings, GitHub, or install the GitHub App on the repository, and run again."
    );
  }
  if (credentialRejected(text)) {
    if (!github) {
      return (
        `${label} could not be cloned from ${remote} because the remote rejected the credentials. ` +
        "Check its access under Settings, Repositories, then run again."
      );
    }
    return (
      `${label} could not be cloned because GitHub rejected the credentials. ` +
      "Reconnect GitHub under Settings, GitHub, and confirm the GitHub App is installed on this repository, then run again."
    );
  }
  return null;
}

function repositoryNotFound(text: string): boolean {
  return (
    /repository not found/i.test(text) ||
    /fatal: repository '.+' not found/i.test(text) ||
    /requested URL returned error: 404/i.test(text)
  );
}

function credentialRejected(text: string): boolean {
  return (
    /authentication failed/i.test(text) ||
    /invalid username or token/i.test(text) ||
    /could not read Username/i.test(text) ||
    /terminal prompts disabled/i.test(text) ||
    /write access to repository not granted/i.test(text) ||
    /requested URL returned error: 401/i.test(text) ||
    /requested URL returned error: 403/i.test(text)
  );
}

function gitFailureText(err: unknown): string {
  const stderr = gitStderr(err);
  return `${stderr}\n${err instanceof Error ? err.message : String(err)}`;
}

function gitStderr(err: unknown): string {
  const stderr = typeof err === "object" && err !== null ? (err as { stderr?: unknown }).stderr : undefined;
  return typeof stderr === "string" ? stderr : "";
}

/**
 * git's own lines for the log, without the command, which spells the
 * credential helper.
 */
function cloneFailureCause(err: unknown): Error {
  const lines = gitStderr(err)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !/credential\.helper|BENTO_PUSH_TOKEN/i.test(line));
  return new Error(lines.slice(-6).join("\n") || "git clone failed");
}

function credentialArguments(): string[] {
  return ["-c", "credential.helper=", "-c", `credential.helper=${CREDENTIAL_HELPER}`];
}

function trustedGitEnv(home: string, token: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    BENTO_PUSH_TOKEN: token,
  };
}

function reasonOf(err: unknown): string {
  if (err instanceof Error) {
    // git writes the useful part to stderr. The message alone is the exit
    // status.
    const stderr = (err as { stderr?: string }).stderr;
    return (stderr?.trim() || err.message).slice(0, 500);
  }
  return String(err);
}
