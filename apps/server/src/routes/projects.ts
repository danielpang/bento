import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zValidator } from "@hono/zod-validator";
import { and, asc, count, countDistinct, desc, eq, ilike, inArray, isNotNull, isNull, max, ne, sql, sum } from "drizzle-orm";
import { bodyLimit } from "hono/body-limit";
import { messageAttachments, stashRunInputs } from "../message-attachments.js";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { TERMINAL_RUN_STATUSES, WORKSPACE_ARTIFACT_DIR, agentCli, checkAgentPairing, modelGuidanceFor } from "@bento/core";
import {
  agentProfiles,
  agentRuns,
  featureEvents,
  features,
  pipelines,
  projects,
  repositories,
  runArtifacts,
  runEvents,
  seedDefaultPipeline,
  stages,
  swarms,
} from "@bento/db";
import { parsePipelineFile, pipelineFile, writePipelineFile } from "../pipeline-file.js";
import { upsertAgentsFromFile } from "../upsert-agents.js";
import type { AppContext } from "../context.js";
import { deferAfterCommit, tenantDb as db } from "../middleware/tenant.js";
import { actor } from "../middleware/actor.js";
import { activeOrg } from "../middleware/actor.js";
import {
  canAccessProject,
  getActiveOrganizationMembership,
  visibleProjectFilter,
} from "../access.js";
import { captureProjectCreated, captureRepositoryAdded } from "../onboarding-analytics.js";
import { candidateDrivers, driverForProject } from "../orchestrator/sandbox-driver.js";
import { seedAgentFor } from "../free-models.js";
import { missingAgentTool, missingToolMessage } from "../tool-availability.js";
import { githubForOrganization } from "../github.js";
import { branchExists, detectDefaultBranch, gitCommonDir, githubRemoteOf, linkGitHubRemotes } from "../orchestrator/repo-remote.js";
import { NEW_REPOSITORY_BRANCH, createProjectRepository } from "../orchestrator/project-workspace.js";
import { ACTIVE_RUN_STATUSES, NO_REPOSITORIES, projectHasRepositories, startRunIfIdle } from "../orchestrator/start-run.js";
import { enqueueRun } from "../orchestrator/queue.js";
import { NOT_COORDINATOR, bareProfileFor } from "../orchestrator/project-chat.js";
import { defaultFeatureBranch } from "../orchestrator/gate-evaluator.js";
import { sessionTitle } from "../orchestrator/session-card.js";
import { UNKNOWN_AGENT, ownedProfile } from "../orchestrator/agent-switch.js";
import { duplicateRepositoryLocation, sameRepositoryLocation } from "../repository-identity.js";
import { projectAnalytics, resolveAnalyticsWindow } from "../project-analytics.js";

/** A session started from the Sessions tab. */
const startSession = z.object({
  cli: agentCli,
  model: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(20000),
  title: z.string().trim().max(200).optional(),
  attachments: messageAttachments.optional(),
  /** A saved agent, `/agent-<name>` in the composer: its skill comes along, and its tool and model win over cli and model. */
  agentProfileId: z.string().uuid().optional(),
  /** Lets the session's agent use a browser: Bento's panel or the person's own. */
  browser: z.enum(["bento", "own"]).optional(),
});

/** Shared by the add and edit routes. Blank arrives as null: no such step. */
const repositoryCommands = {
  setupCommand: z.string().max(4000).nullish().transform((v) => v?.trim() || null),
  testCommand: z.string().max(4000).nullish().transform((v) => v?.trim() || null),
};

/**
 * A repository's base branch. Blank means "ask the checkout". Validated by
 * git's own rules (`git check-ref-format --branch`): `release+2` is a real
 * branch, and those rules keep the name out of refspec syntax, where it is
 * spliced.
 */
const branchName = z
  .string()
  .trim()
  .max(200)
  .refine(
    (v) =>
      v === "" ||
      (!/[\x00-\x20\x7f~^:?*[\\]/.test(v) &&
        !v.startsWith("-") &&
        !v.startsWith("/") &&
        !v.endsWith("/") &&
        !v.endsWith(".") &&
        !v.endsWith(".lock") &&
        !v.includes("..") &&
        !v.includes("//") &&
        !v.includes("@{") &&
        !v.split("/").some((part) => part.startsWith(".")) &&
        v !== "@"),
    { message: "that is not a branch name git accepts" },
  )
  .transform((v) => v || undefined);

const repositoryInput = z.object({
  /** Directory name inside the workspace. Defaults to the folder name. */
  // Names become directory names inside the feature workspace, so a dots-only
  // name like ".." would escape it.
  name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, "use letters, numbers, dots, dashes, or underscores")
    .refine((v) => !/^\.+$/.test(v), "name cannot be only dots")
    // Reserved for the workspace's own artifacts directory: a checkout with
    // that name would be swept up by artifact capture and could never be
    // reaped.
    .refine((v) => v !== WORKSPACE_ARTIFACT_DIR, `${WORKSPACE_ARTIFACT_DIR} is reserved for agent output`)
    .optional(),
  localPath: z.string().min(1).optional(),
  repoUrl: z.string().optional(),
  githubRepoId: z.string().regex(/^\d+$/).optional(),
  defaultBranch: branchName.optional(),
  ...repositoryCommands,
}).refine((value) => value.localPath || value.githubRepoId, {
  message: "provide a local path or GitHub repository",
});

/** Shared by creation and rename, so one door cannot refuse what the other accepts. */
const projectName = z.string().trim().min(1).max(200).regex(/^[^\r\n]+$/, "name must be one line");

const COMPLETION_RANGES = ["1d", "1w", "1m", "3m", "6m", "1y"] as const;
const completionWindows: Record<
  (typeof COMPLETION_RANGES)[number],
  { unit: "hour" | "day" | "week" | "month"; buckets: number }
> = {
  "1d": { unit: "hour", buckets: 24 },
  "1w": { unit: "day", buckets: 7 },
  "1m": { unit: "day", buckets: 30 },
  "3m": { unit: "week", buckets: 13 },
  "6m": { unit: "week", buckets: 26 },
  "1y": { unit: "month", buckets: 12 },
};

/**
 * Repositories are optional at creation: the person naming a project is often
 * not the one who can connect the GitHub App. `newRepository` asks a local
 * server for a new, empty one instead, for work that starts from nothing.
 */
const createProject = z.object({
  name: projectName,
  localPath: z.string().min(1).optional(),
  defaultBranch: branchName.optional(),
  repositories: z.array(repositoryInput).max(20).optional(),
  newRepository: z.boolean().optional(),
});

/**
 * Resolves a typed checkout path, or says why not. A tilde is expanded and
 * the result must exist: the server's home may not be the typist's. Local
 * mode only, since elsewhere the path is on the runner.
 */
async function resolveLocalCheckout(input: string): Promise<{ path: string } | { error: string }> {
  const trimmed = input.trim();
  const expanded =
    trimmed === "~"
      ? os.homedir()
      : trimmed.startsWith("~/")
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;

  if (!path.isAbsolute(expanded)) {
    return { error: `Use the full path to the checkout, starting at the root, rather than ${trimmed}.` };
  }
  if (!(await isDirectory(expanded))) {
    // The tilde case names both the typed path and the server's home, which
    // is the surprise.
    return {
      error: trimmed.startsWith("~")
        ? `The server's home is ${os.homedir()}, so ${trimmed} means ${expanded}, and nothing is there. Type the full path to the checkout instead.`
        : `${expanded} does not exist on the machine running the server. For Docker Compose, set BENTO_REPOS in .env to an absolute directory containing this checkout, then recreate the server container.`,
    };
  }
  return { path: expanded };
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

function repoNameFromPath(localPath: string): string {
  const base = localPath.replace(/\/+$/, "").split("/").pop() ?? "repo";
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "-");
  // A path ending in "." or ".." must not become a traversing directory.
  return /^\.+$/.test(cleaned) || cleaned === "" ? "repo" : cleaned;
}

/**
 * Points the project's `localPath`, `repoUrl` and `defaultBranch` at its
 * first repository, which the single repository case and the GitHub gate
 * criteria read.
 */
async function mirrorFirstRepository(
  database: ReturnType<typeof db>,
  projectId: string,
  first: { localPath: string; repoUrl: string | null; githubRepoId: string | null; defaultBranch: string },
): Promise<void> {
  await database
    .update(projects)
    .set({
      localPath: first.localPath,
      repoUrl: first.repoUrl,
      githubRepoId: first.githubRepoId,
      defaultBranch: first.defaultBranch,
    })
    .where(eq(projects.id, projectId));
}

/**
 * Makes repository names unique. The reserved artifacts name starts out
 * taken, because a name derived from GitHub or a path arrives unchecked.
 */
function uniqueNames(names: string[]): string[] {
  const seen = new Map<string, number>([[WORKSPACE_ARTIFACT_DIR, 1]]);
  return names.map((name) => {
    const count = seen.get(name) ?? 0;
    seen.set(name, count + 1);
    return count === 0 ? name : `${name}-${count + 1}`;
  });
}

type RepositoryInput = z.infer<typeof repositoryInput>;

type ResolvedRepository = Omit<RepositoryInput, "localPath" | "githubRepoId" | "repoUrl" | "defaultBranch"> & {
  localPath: string;
  defaultBranch: string;
  githubRepoId: string | null;
  repoUrl: string | null;
};

type RepositoryResolution = { ok: true; repo: ResolvedRepository } | { ok: false; error: string };

const UNAVAILABLE = "repository is not available to this organization";
const NEW_REPOSITORY_UNAVAILABLE = "Only Bento on your own machine can start a project with a new repository. Choose a repository instead.";

async function resolveRepositoryInput(
  ctx: AppContext,
  c: Context,
  input: RepositoryInput,
  organizationId: string | null,
  driver: { workspace: "host" | "clone" },
): Promise<RepositoryResolution> {
  if (!input.githubRepoId) {
    // A clone driver has no host filesystem to mount a path onto. The caller
    // passes the project's driver, or the deployment default.
    if (driver.workspace === "clone") return { ok: false, error: UNAVAILABLE };
    // A hosted installation token must never be selected from a URL the
    // caller supplied. Runner/local paths carry no server credential.
    if (ctx.env.BENTO_MODE === "multi" && input.repoUrl) return { ok: false, error: UNAVAILABLE };
    if (!input.localPath) return { ok: false, error: UNAVAILABLE };

    let localPath = input.localPath;
    if (ctx.env.BENTO_MODE === "local") {
      const resolved = await resolveLocalCheckout(input.localPath);
      if ("error" in resolved) return { ok: false, error: resolved.error };
      localPath = resolved.path;
    }

    // The checkout usually knows its GitHub remote. Local mode only: a hosted
    // installation token must not follow a caller supplied path.
    const repoUrl =
      input.repoUrl ??
      (ctx.env.BENTO_MODE === "multi" ? null : await githubRemoteOf(localPath));
    const branch = await resolveBaseBranch(ctx, localPath, input.defaultBranch);
    if ("error" in branch) return { ok: false, error: branch.error };
    return { ok: true, repo: { ...input, localPath, githubRepoId: null, repoUrl, defaultBranch: branch.branch } };
  }

  const github = await githubForOrganization(ctx, organizationId);
  if (!github) return { ok: false, error: UNAVAILABLE };
  const allowed = await github.listRepositories();
  const selected = allowed.find((repo) => String(repo.id) === input.githubRepoId);
  if (!selected) return { ok: false, error: UNAVAILABLE };
  return {
    ok: true,
    repo: {
      ...input,
      name: input.name ?? selected.name,
      localPath: selected.fullName,
      repoUrl: selected.url,
      githubRepoId: String(selected.id),
      // A team whose work lands on a release or develop branch overrides
      // GitHub's default here.
      defaultBranch: input.defaultBranch ?? selected.defaultBranch,
    },
  };
}

/**
 * Two paths in one git repository, such as two folders of a monorepo or two
 * worktrees. A card has one branch per repository and git checks a branch out
 * once, so the second checkout would remove the first. Local mode only, since
 * elsewhere the paths are on the runner.
 */
async function sharedGitRepository<T extends { localPath: string }>(ctx: AppContext, repos: readonly T[]): Promise<[T, T] | null> {
  if (ctx.env.BENTO_MODE !== "local") return null;
  const dirs = await Promise.all(repos.map((repo) => gitCommonDir(repo.localPath)));
  const seen = new Map<string, T>();
  for (const [i, repo] of repos.entries()) {
    const dir = dirs[i];
    if (!dir) continue;
    const first = seen.get(dir);
    if (first) return [first, repo];
    seen.set(dir, repo);
  }
  return null;
}

/**
 * The base branch for a checkout by path: the one named, checked against the
 * checkout, or its default. Outside local mode the checkout is on the runner,
 * so the name is taken as given and blank means `main`.
 */
async function resolveBaseBranch(
  ctx: AppContext,
  localPath: string,
  requested: string | undefined,
): Promise<{ branch: string } | { error: string }> {
  if (ctx.env.BENTO_MODE !== "local") return { branch: requested ?? "main" };
  if (!requested) return { branch: (await detectDefaultBranch(localPath)) ?? "main" };
  if (await branchExists(localPath, requested)) return { branch: requested };
  return {
    error: `${localPath} has no branch named ${requested}. Check the name, fetch it if it only exists on the remote, or leave the base branch blank to use the repository's default.`,
  };
}

/**
 * The base branch after an edit. Blank asks GitHub or, in local mode, the
 * checkout. Elsewhere blank keeps what is stored, since `main` could be
 * wrong.
 */
async function editedBaseBranch(
  ctx: AppContext,
  existing: { localPath: string; githubRepoId: string | null; organizationId: string | null; defaultBranch: string },
  requested: string | undefined,
): Promise<{ branch: string } | { error: string }> {
  if (existing.githubRepoId) {
    if (requested) return { branch: requested };
    const github = await githubForOrganization(ctx, existing.organizationId);
    const repo = (await github?.listRepositories())?.find((r) => String(r.id) === existing.githubRepoId);
    if (!repo) {
      return { error: "Could not read this repository's default branch from GitHub. Type the branch name instead." };
    }
    return { branch: repo.defaultBranch };
  }
  if (ctx.env.BENTO_MODE !== "local" && !requested) return { branch: existing.defaultBranch };
  return resolveBaseBranch(ctx, existing.localPath, requested);
}

/** Case-folded, id as tie break. Unordered, an update moves the row last. */
const byName = [sql`lower(${projects.name})`, asc(projects.id)];

export function projectRoutes(ctx: AppContext) {
  return new Hono()
    .get("/", async (c) => {
      const rows = await db(c, ctx)
        .select()
        .from(projects)
        .where(await visibleProjectFilter(ctx, c))
        .orderBy(...byName);
      return c.json(rows);
    })
    .post("/", zValidator("json", createProject), async (c) => {
      const body = c.req.valid("json");
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (ctx.env.BENTO_MODE === "multi" && activeOrg(c) && !membership) {
        return c.json({ error: "organization not found" }, 404);
      }
      const requestedInputs =
        body.repositories && body.repositories.length > 0
          ? body.repositories
          : body.localPath
            ? [
                {
                  localPath: body.localPath,
                  defaultBranch: body.defaultBranch,
                  setupCommand: null,
                  testCommand: null,
                },
              ]
            : [];
      // Checked against the driver the project's first run would use: "auto"
      // on a hosted deployment is a clone driver, which cannot mount a path.
      // The add-repository route refuses the same input.
      const newProjectDriver = candidateDrivers(ctx.drivers, "auto").driver;
      if (body.newRepository) {
        if (requestedInputs.length > 0) {
          return c.json({ error: "choose a repository or ask for a new one, not both" }, 400);
        }
        // A clone driver has nowhere to put a folder on this machine.
        if (ctx.env.BENTO_MODE !== "local" || newProjectDriver.workspace === "clone") {
          return c.json({ error: NEW_REPOSITORY_UNAVAILABLE }, 400);
        }
        try {
          requestedInputs.push({
            localPath: await createProjectRepository(ctx.env.BENTO_DATA_DIR, body.name),
            defaultBranch: NEW_REPOSITORY_BRANCH,
            setupCommand: null,
            testCommand: null,
          });
        } catch (err) {
          console.error("could not create a repository for a new project:", err);
          return c.json({ error: "Bento could not create a folder for this project. Check that git is installed." }, 500);
        }
      }
      const resolve = (requested: RepositoryInput) =>
        resolveRepositoryInput(ctx, c, requested, membership?.organizationId ?? null, newProjectDriver);
      const repoInputs: ResolvedRepository[] = [];
      // Each local checkout asks its remote for the default branch, so they ask at once.
      const together = ctx.env.BENTO_MODE === "local" ? await Promise.all(requestedInputs.map(resolve)) : null;
      for (const [i, requested] of requestedInputs.entries()) {
        const resolved = together?.[i] ?? (await resolve(requested));
        if (!resolved.ok) return c.json({ error: resolved.error }, 400);
        repoInputs.push(resolved.repo);
      }
      if (duplicateRepositoryLocation(repoInputs)) {
        return c.json({ error: "the same repository was selected more than once" }, 400);
      }
      const shared = await sharedGitRepository(ctx, repoInputs);
      if (shared) {
        return c.json({ error: `${shared[0].localPath} and ${shared[1].localPath} are in the same git repository. Add it once.` }, 400);
      }

      const names = uniqueNames(repoInputs.map((r) => r.name ?? repoNameFromPath(r.localPath)));
      /** Absent when the project starts without a checkout. */
      const first = repoInputs[0];

      const [project] = await db(c, ctx)
        .insert(projects)
        .values({
          ownerId: actor(c),
          organizationId: membership?.organizationId ?? null,
          name: body.name,
          // Mirrors the first repository for single repo callers and the
          // GitHub gate criteria.
          localPath: first?.localPath ?? null,
          repoUrl: first?.repoUrl ?? null,
          githubRepoId: first?.githubRepoId ?? null,
          defaultBranch: first?.defaultBranch ?? body.defaultBranch ?? "main",
        })
        .returning();
      if (!project) return c.json({ error: "something went wrong saving the project; try again" }, 500);

      if (repoInputs.length > 0) {
        await db(c, ctx).insert(repositories).values(
          repoInputs.map((repo, i) => ({
            projectId: project.id,
            name: names[i]!,
            localPath: repo.localPath,
            repoUrl: repo.repoUrl ?? null,
            githubRepoId: repo.githubRepoId,
            defaultBranch: repo.defaultBranch,
            setupCommand: repo.setupCommand ?? null,
            testCommand: repo.testCommand ?? null,
            position: i,
          })),
        );
      }

      // With the owner, so the pipeline arrives with an agent on every stage.
      await seedDefaultPipeline(db(c, ctx), project.id, {
        ownerId: actor(c),
        organizationId: membership?.organizationId ?? null,
        agent: await seedAgentFor(ctx, db(c, ctx), actor(c), membership?.organizationId ?? null),
      });
      const createdBy = actor(c);
      deferAfterCommit(c, async () => {
        captureProjectCreated(ctx.analytics, {
          userId: createdBy,
          organizationId: project.organizationId,
          projectId: project.id,
          repositoryCount: repoInputs.length,
        });
      });
      return c.json(project, 201);
    })
    .get("/:id/repositories", async (c) => {
      if (!(await canAccessProject(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx)
        .select()
        .from(repositories)
        .where(eq(repositories.projectId, c.req.param("id")))
        .orderBy(asc(repositories.position));
      // Create PR stays disabled until the stored row has a remote, so a
      // local project's is linked here, including an origin added later.
      if (ctx.env.BENTO_MODE === "multi") return c.json(rows);
      return c.json(await linkGitHubRemotes(db(c, ctx), rows));
    })
    .post("/:id/repositories", zValidator("json", repositoryInput), async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (ctx.env.BENTO_MODE === "multi" && activeOrg(c) && !membership) {
        return c.json({ error: "not found" }, 404);
      }
      const requested = c.req.valid("json");
      const [project] = await db(c, ctx)
        .select({ sandboxProvider: projects.sandboxProvider, ownerId: projects.ownerId })
        .from(projects)
        .where(eq(projects.id, projectId))
        .limit(1);
      const driver = project
        ? await driverForProject(ctx, project, actor(c))
        : ctx.drivers.default;
      const resolved = await resolveRepositoryInput(
        ctx,
        c,
        requested,
        membership?.organizationId ?? null,
        driver,
      );
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      const body = resolved.repo;

      const result = await db(c, ctx).transaction(async (tx) => {
        // Serializes adds to this project across sessions and processes, so
        // two requests cannot both pass the duplicate check.
        const [lockedProject] = await tx
          .select({ id: projects.id })
          .from(projects)
          .where(eq(projects.id, projectId))
          .for("update");
        if (!lockedProject) return { kind: "missing" as const };

        const existing = await tx.select().from(repositories).where(eq(repositories.projectId, projectId));
        const alreadyConnected = existing.find((row) => sameRepositoryLocation(row, body));
        if (alreadyConnected) return { kind: "duplicate" as const, name: alreadyConnected.name };
        for (const row of existing) {
          if (await sharedGitRepository(ctx, [row, body])) return { kind: "shared" as const, name: row.name };
        }

        const wanted = body.name ?? repoNameFromPath(body.localPath);
        // The reserved artifacts directory counts as taken; see uniqueNames.
        const taken = new Set([WORKSPACE_ARTIFACT_DIR, ...existing.map((r) => r.name)]);
        let name = wanted;
        for (let i = 2; taken.has(name); i++) name = `${wanted}-${i}`;

        const [row] = await tx
          .insert(repositories)
          .values({
            projectId,
            name,
            localPath: body.localPath,
            repoUrl: body.repoUrl ?? null,
            githubRepoId: body.githubRepoId,
            defaultBranch: body.defaultBranch,
            setupCommand: body.setupCommand ?? null,
            testCommand: body.testCommand ?? null,
            // One past the highest, not the row count, which repeats a
            // position when the rows are not contiguous.
            position: existing.reduce((highest, r) => Math.max(highest, r.position + 1), 0),
          })
          .returning();
        return { kind: "added" as const, row };
      });
      if (result.kind === "missing") return c.json({ error: "not found" }, 404);
      if (result.kind === "duplicate") {
        return c.json({ error: `This checkout is already connected as ${result.name}.` }, 409);
      }
      if (result.kind === "shared") {
        return c.json({ error: `This folder is in the same git repository as ${result.name}, which is already connected.` }, 409);
      }
      const row = result.row;
      const addedBy = actor(c);
      deferAfterCommit(c, async () => {
        captureRepositoryAdded(ctx.analytics, {
          userId: addedBy,
          organizationId: membership?.organizationId ?? null,
          projectId,
          repositoryCount: 1,
          source: "project_settings",
        });
      });
      return c.json(row, 201);
    })
    /** Edits commands in place: re-adding would lose position and pull requests. */
    .patch(
      "/:id/repositories/:repoId",
      zValidator("json", z.object({ ...repositoryCommands, defaultBranch: branchName }).partial()),
      async (c) => {
        const projectId = c.req.param("id");
        if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
        const body = c.req.valid("json");
        const where = and(eq(repositories.id, c.req.param("repoId")), eq(repositories.projectId, projectId));

        // A blank branch means "the repository's default again", as at add.
        let defaultBranch: string | undefined;
        if ("defaultBranch" in body) {
          const [existing] = await db(c, ctx).select().from(repositories).where(where);
          if (!existing) return c.json({ error: "not found" }, 404);
          const branch = await editedBaseBranch(ctx, existing, body.defaultBranch);
          if ("error" in branch) return c.json({ error: branch.error }, 400);
          defaultBranch = branch.branch;
        }

        const [updated] = await db(c, ctx)
          .update(repositories)
          .set({
            ...("setupCommand" in body ? { setupCommand: body.setupCommand ?? null } : {}),
            ...("testCommand" in body ? { testCommand: body.testCommand ?? null } : {}),
            ...(defaultBranch ? { defaultBranch } : {}),
            updatedAt: new Date(),
          })
          .where(where)
          .returning();
        if (!updated) return c.json({ error: "not found" }, 404);
        if (defaultBranch && updated.position === 0) await mirrorFirstRepository(db(c, ctx), projectId, updated);
        return c.json(updated);
      },
    )
    .delete("/:id/repositories/:repoId", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const rows = await db(c, ctx)
        .select()
        .from(repositories)
        .where(eq(repositories.projectId, projectId))
        .orderBy(asc(repositories.position));
      if (rows.length <= 1) {
        return c.json({ error: "a project needs at least one repository" }, 409);
      }
      // 404 rather than a silent success for a row already removed.
      if (!rows.some((r) => r.id === c.req.param("repoId"))) return c.json({ error: "not found" }, 404);

      await db(c, ctx)
        .delete(repositories)
        .where(and(eq(repositories.id, c.req.param("repoId")), eq(repositories.projectId, projectId)));

      // Positions are closed up rather than left with a hole.
      const remaining = rows.filter((r) => r.id !== c.req.param("repoId"));
      for (const [position, repo] of remaining.entries()) {
        if (repo.position === position) continue;
        await db(c, ctx).update(repositories).set({ position }).where(eq(repositories.id, repo.id));
      }
      await mirrorFirstRepository(db(c, ctx), projectId, remaining[0]!);
      return c.json({ ok: true });
    })
    .get("/:id", async (c) => {
      if (!(await canAccessProject(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const [project] = await db(c, ctx).select().from(projects).where(eq(projects.id, c.req.param("id")));
      return c.json(project);
    })
    /**
     * One entry per card that has runs, judge runs left out; archived cards
     * only with `?archived=true`, and `q` matches titles. `archivedCount` counts
     * every archived one, whatever `q` says. Two queries
     * sized by card count: a grouped rollup, and the newest run per card by
     * DISTINCT ON over the (feature, queued_at) index.
     */
    .get("/:id/sessions", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);

      const archived = c.req.query("archived") === "true";
      const q = c.req.query("q")?.trim();
      const pattern = q ? `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null;
      const projectRuns = and(eq(features.projectId, projectId), NOT_COORDINATOR, ne(agentRuns.role, "judge"));
      const conversationRuns = and(
        projectRuns,
        archived ? isNotNull(features.archivedAt) : isNull(features.archivedAt),
        pattern ? ilike(features.title, pattern) : undefined,
      );
      const [totals, latest, [archivedTotal]] = await Promise.all([
        db(c, ctx)
          .select({
            featureId: agentRuns.featureId,
            title: features.title,
            runCount: count(agentRuns.id),
            // sum() skips nulls, so null means no run on the card reported a
            // figure, which is not $0.
            totalCostUsd: sum(agentRuns.costUsd),
          })
          .from(agentRuns)
          .innerJoin(features, eq(features.id, agentRuns.featureId))
          .where(conversationRuns)
          .groupBy(agentRuns.featureId, features.title),
        db(c, ctx)
          .selectDistinctOn([agentRuns.featureId], {
            featureId: agentRuns.featureId,
            id: agentRuns.id,
            status: agentRuns.status,
            agentProfileId: agentRuns.agentProfileId,
            queuedAt: agentRuns.queuedAt,
            startedAt: agentRuns.startedAt,
            endedAt: agentRuns.endedAt,
            costUsd: agentRuns.costUsd,
            // Named here, because the console's agent list predates an agent
            // a new session just made.
            agentName: agentProfiles.name,
            agentCli: agentProfiles.cli,
            agentModel: agentProfiles.model,
          })
          .from(agentRuns)
          .innerJoin(features, eq(features.id, agentRuns.featureId))
          .leftJoin(agentProfiles, eq(agentProfiles.id, agentRuns.agentProfileId))
          .where(conversationRuns)
          .orderBy(agentRuns.featureId, desc(agentRuns.queuedAt)),
        db(c, ctx)
          .select({ n: countDistinct(agentRuns.featureId) })
          .from(agentRuns)
          .innerJoin(features, eq(features.id, agentRuns.featureId))
          .where(and(projectRuns, isNotNull(features.archivedAt))),
      ]);

      const latestByFeature = new Map(latest.map(({ featureId, ...run }) => [featureId, run]));
      const sessions = totals
        .map((row) => ({
          featureId: row.featureId,
          title: row.title,
          runCount: Number(row.runCount),
          totalCostUsd: row.totalCostUsd === null ? null : Number(row.totalCostUsd),
          latestRun: latestByFeature.get(row.featureId)!,
        }))
        .filter((s) => s.latestRun !== undefined)
        .sort((a, b) => b.latestRun.queuedAt.getTime() - a.latestRun.queuedAt.getTime());
      return c.json({ sessions, archivedCount: Number(archivedTotal?.n ?? 0) });
    })
    /**
     * Starts a conversation without a stage: a standalone backlog card, so
     * nothing publishes or gates (`isSessionCard`). The run names the first
     * stage only because every card run names one. The agent is a bare one
     * with that tool and model, reused or created.
     */
    .post("/:id/sessions", bodyLimit({ maxSize: 12 * 1024 * 1024 }), zValidator("json", startSession), async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const body = c.req.valid("json");
      if (body.attachments?.length && !ctx.artifacts) return c.json({ error: "This server has no file storage, so it cannot take files with a first message." }, 409);
      const named = body.agentProfileId ? await ownedProfile(db(c, ctx), actor(c), body.agentProfileId) : null;
      if (body.agentProfileId && !named) return c.json({ error: UNKNOWN_AGENT, code: "UNKNOWN_AGENT" }, 400);
      if (named) Object.assign(body, { cli: named.cli, model: named.model });
      const pairing = checkAgentPairing(body.cli, body.model);
      if (pairing.status === "impossible") return c.json({ error: pairing.detail }, 400);
      const tx = db(c, ctx);
      if (!(await projectHasRepositories(tx, projectId))) return c.json({ error: NO_REPOSITORIES }, 409);

      const [project] = await tx.select().from(projects).where(eq(projects.id, projectId)).limit(1);
      const [pipeline] = await tx.select().from(pipelines).where(eq(pipelines.projectId, projectId)).limit(1);
      if (!project || !pipeline) return c.json({ error: "project has no pipeline" }, 400);
      if (named && named.organizationId !== project.organizationId) return c.json({ error: UNKNOWN_AGENT, code: "UNKNOWN_AGENT" }, 400);
      // A CLI this computer does not have is refused now, before a card
      // exists.
      if ((project.executor ?? "server") === "server") {
        const missing = await missingAgentTool(ctx, await driverForProject(ctx, project, actor(c)), body.cli);
        if (missing) return c.json({ error: missingToolMessage("local-process", missing, body.cli), code: "TOOL_NOT_INSTALLED" }, 409);
      }
      const [firstStage] = await tx
        .select({ id: stages.id })
        .from(stages)
        .where(eq(stages.pipelineId, pipeline.id))
        .orderBy(asc(stages.position))
        .limit(1);
      if (!firstStage) return c.json({ error: "Add a stage to this project's pipeline before starting a session." }, 400);

      const profileId = named?.id ?? await bareProfileFor(tx, {
        organizationId: project.organizationId,
        ownerId: actor(c),
        cli: body.cli,
        model: body.model,
      });

      const featureId = crypto.randomUUID();
      const title = body.title || sessionTitle(body.prompt);
      const [feature] = await tx
        .insert(features)
        .values({
          id: featureId,
          projectId,
          pipelineId: pipeline.id,
          title,
          description: body.prompt,
          standalone: true,
          browser: body.browser ?? null,
          branchName: defaultFeatureBranch({ id: featureId, title }),
        })
        .returning();
      if (!feature) return c.json({ error: "something went wrong starting the session; try again" }, 500);

      const executor = project.executor ?? "server";
      const run = await startRunIfIdle(tx, {
        type: "pipeline" as const,
        featureId: feature.id,
        stageId: firstStage.id,
        agentProfileId: profileId,
        prompt: body.prompt,
        cliSessionId: null,
        executor,
        startedBy: actor(c),
      }, ctx.entitlements, ctx.analytics, (task) => deferAfterCommit(c, async () => task()), ctx.env.BENTO_MODE);
      if (run === "busy" || run === "gone" || "outOfCompute" in run) {
        // A card nobody can talk to is not a session, so it is deleted.
        await tx.delete(features).where(eq(features.id, feature.id));
        if (run !== "busy" && run !== "gone") return c.json({ error: run.outOfCompute, code: "PLAN_LIMIT" }, 402);
        return c.json({ error: "something went wrong starting the session; try again" }, 500);
      }
      if (body.attachments?.length) {
        const inputFiles = await stashRunInputs(ctx, run.id, body.attachments);
        await tx.update(agentRuns).set({ inputFiles }).where(eq(agentRuns.id, run.id));
      }
      const startedBy = actor(c);
      deferAfterCommit(c, async () => {
        ctx.analytics?.capture({
          event: "feature card created",
          userId: startedBy,
          organizationId: feature.organizationId,
          properties: { feature_id: feature.id, project_id: projectId, source: "session" },
        });
      });
      if (executor === "server") await enqueueRun(ctx, run.id);
      return c.json({ featureId: feature.id, run }, 201);
    })
    /**
     * One row per card with artifacts, newest first. Metadata only: bytes and
     * storage keys never leave the artifact routes.
     */
    .get("/:id/artifacts", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);

      const pipelineOnly = and(
        eq(features.projectId, projectId),
        NOT_COORDINATOR,
        eq(runArtifacts.type, "pipeline"),
      );

      const grouped = await db(c, ctx)
        .select({
          featureId: features.id,
          title: features.title,
          artifactCount: count(runArtifacts.id),
          latestCreatedAt: max(runArtifacts.createdAt),
        })
        .from(features)
        .innerJoin(runArtifacts, eq(runArtifacts.featureId, features.id))
        .where(pipelineOnly)
        .groupBy(features.id, features.title)
        .orderBy(desc(max(runArtifacts.createdAt)), asc(features.id));

      if (grouped.length === 0) return c.json([]);

      const featureIds = grouped.map((row) => row.featureId);
      const [newestRows, kindRows] = await Promise.all([
        db(c, ctx)
          .selectDistinctOn([runArtifacts.featureId], {
            featureId: runArtifacts.featureId,
            artifactId: runArtifacts.id,
            kind: runArtifacts.kind,
            content: runArtifacts.content,
          })
          .from(runArtifacts)
          .innerJoin(features, eq(features.id, runArtifacts.featureId))
          .where(and(pipelineOnly, inArray(features.id, featureIds)))
          .orderBy(runArtifacts.featureId, desc(runArtifacts.createdAt)),
        db(c, ctx)
          .select({ featureId: runArtifacts.featureId, kind: runArtifacts.kind, path: runArtifacts.path })
          .from(runArtifacts)
          .innerJoin(features, eq(features.id, runArtifacts.featureId))
          .where(and(pipelineOnly, inArray(features.id, featureIds)))
          .orderBy(desc(runArtifacts.createdAt), asc(runArtifacts.id)),
      ]);

      const previewByFeature = new Map(
        newestRows.filter((row) => row.featureId).map((row) => [row.featureId!, row]),
      );
      const kindsByFeature = new Map<string, Set<string>>();
      const pathsByFeature = new Map<string, string[]>();
      for (const row of kindRows) {
        if (!row.featureId) continue;
        const set = kindsByFeature.get(row.featureId) ?? new Set<string>();
        set.add(row.kind);
        kindsByFeature.set(row.featureId, set);
        const paths = pathsByFeature.get(row.featureId) ?? [];
        paths.push(row.path);
        pathsByFeature.set(row.featureId, paths);
      }

      const kindOrder = ["markdown", "mermaid", "image", "html", "file"] as const;
      const cards = grouped.map((row) => {
        const previewRow = previewByFeature.get(row.featureId)!;
        const kinds = kindOrder.filter((kind) => kindsByFeature.get(row.featureId)?.has(kind));
        const preview: {
          artifactId: string;
          kind: (typeof kindOrder)[number];
          markdownExcerpt?: string;
        } = {
          artifactId: previewRow.artifactId,
          kind: previewRow.kind as (typeof kindOrder)[number],
        };
        if (previewRow.kind === "markdown" && previewRow.content) {
          preview.markdownExcerpt = previewRow.content.slice(0, 2000);
        }
        return {
          featureId: row.featureId,
          title: row.title,
          artifactCount: Number(row.artifactCount),
          kinds,
          latestCreatedAt: row.latestCreatedAt!.toISOString(),
          paths: pathsByFeature.get(row.featureId) ?? [],
          preview,
        };
      });
      return c.json(cards);
    })
    .patch(
      "/:id",
      zValidator(
        "json",
        z.object({
          name: projectName.optional(),
          autoStartPipeline: z.boolean().optional(),
          sessionAutoArchiveDays: z.number().int().min(0).max(3650).optional(),
        }),
      ),
      async (c) => {
        const projectId = c.req.param("id");
        if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
        const body = c.req.valid("json");
        const [project] = await db(c, ctx).select().from(projects).where(eq(projects.id, projectId));
        if (!project) return c.json({ error: "not found" }, 404);

        const patch: Partial<typeof projects.$inferInsert> = { updatedAt: new Date() };
        if (body.name !== undefined) patch.name = body.name;
        if (body.autoStartPipeline !== undefined) patch.autoStartPipeline = body.autoStartPipeline;
        if (body.sessionAutoArchiveDays !== undefined) patch.sessionAutoArchiveDays = body.sessionAutoArchiveDays;
        const [updated] = await db(c, ctx)
          .update(projects)
          .set(patch)
          .where(eq(projects.id, projectId))
          .returning();
        if (!updated) return c.json({ error: "not found" }, 404);
        return c.json(updated);
      },
    )
    /**
     * Deletes the project and everything under it. Refused while an agent is
     * working, since its sandbox would outlive the row. Sandbox rows go,
     * containers do not: that sweep belongs in a job, not a request holding a
     * connection.
     */
    .delete("/:id", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);

      const [working] = await db(c, ctx)
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .innerJoin(features, eq(features.id, agentRuns.featureId))
        .where(and(eq(features.projectId, projectId), inArray(agentRuns.status, [...ACTIVE_RUN_STATUSES])))
        .limit(1);
      if (working) {
        return c.json(
          { error: "an agent is still working a card here; wait for it to finish or cancel it first" },
          409,
        );
      }

      // Counted first: the cards go with the project.
      const [held] = await db(c, ctx)
        .select({ cards: count(features.id) })
        .from(features)
        .where(eq(features.projectId, projectId));

      const deleted = await db(c, ctx)
        .delete(projects)
        .where(eq(projects.id, projectId))
        .returning({ id: projects.id });
      // 404 for a row nothing touched: success would say the same to "deleted
      // it" and "that is not yours".
      if (deleted.length === 0) return c.json({ error: "not found" }, 404);
      return c.json({ ok: true, deletedCards: Number(held?.cards ?? 0) });
    })
    /**
     * Line-based board snapshot (getBoardSnapshot), one record per line:
     * stage|<id>|<position>|<name> and feature|<id>|<stageId or
     * ->|<status>|<lastRunStatus or ->|<lastRunId or ->|<costUsd or
     * ->|<output or ->|<title>. Title is last so it may contain pipes.
     */
    .get("/:id/board/plain", async (c) => {
      if (!(await canAccessProject(ctx, c, c.req.param("id")))) return c.text("error|not found", 404);
      const projectId = c.req.param("id");
      const [pipeline] = await db(c, ctx).select().from(pipelines).where(eq(pipelines.projectId, projectId));
      if (!pipeline) return c.text("error|no pipeline", 404);
      const stageRows = await db(c, ctx)
        .select()
        .from(stages)
        .where(eq(stages.pipelineId, pipeline.id))
        .orderBy(stages.position);
      const featureRows = await db(c, ctx).select().from(features).where(and(eq(features.projectId, projectId), NOT_COORDINATOR));
      const runRows = await db(c, ctx)
        .select()
        .from(agentRuns)
        .where(
          inArray(
            agentRuns.featureId,
            featureRows.map((f) => f.id),
          ),
        )
        .orderBy(desc(agentRuns.queuedAt));

      /**
       * The agent's latest line for cards being worked or just failed: one
       * indexed lookup per such card, bounded by concurrent agents.
       */
      const outputByFeature = new Map<string, string>();
      for (const f of featureRows) {
        const lastRun = runRows.find((r) => r.featureId === f.id);
        if (!lastRun) continue;
        if (!["starting", "running", "failed"].includes(lastRun.status)) continue;
        const [spoken] = await db(c, ctx)
          .select({ payload: runEvents.payload })
          .from(runEvents)
          .where(and(eq(runEvents.runId, lastRun.id), eq(runEvents.type, "message")))
          .orderBy(desc(runEvents.seq))
          .limit(1);
        const text = (spoken?.payload as { text?: string } | undefined)?.text;
        if (typeof text === "string" && text.trim()) {
          // Pipes and newlines belong to the protocol. Only the title, which
          // comes last, may carry them.
          outputByFeature.set(f.id, text.replaceAll(/[\r\n|]+/g, " ").trim().slice(0, 160));
        }
      }

      const lines: string[] = [];
      for (const s of stageRows) lines.push(`stage|${s.id}|${s.position}|${s.name}`);
      for (const f of featureRows) {
        const lastRun = runRows.find((r) => r.featureId === f.id);
        const reported = runRows.filter((r) => r.featureId === f.id && r.costUsd !== null);
        const cost = reported.length > 0 ? reported.reduce((sum, r) => sum + Number(r.costUsd), 0) : null;
        lines.push(
          `feature|${f.id}|${f.currentStageId ?? "-"}|${f.status}|${lastRun?.status ?? "-"}|${lastRun?.id ?? "-"}|${
            cost === null ? "-" : cost.toFixed(2)
          }|${outputByFeature.get(f.id) || "-"}|${f.title}`,
        );
      }
      // A live agent held between turns is waiting for a message, not working.
      for (const f of featureRows) {
        const lastRun = runRows.find((r) => r.featureId === f.id);
        if (lastRun && ["starting", "running"].includes(lastRun.status) && ctx.bus.runTurn(lastRun.id) === "waiting") {
          lines.push(`waiting|${f.id}`);
        }
      }
      return c.text(lines.join("\n"));
    })
    /** Spend by card, stage and agent. As isSpendRun(): finished work, never a judge. */
    .get("/:id/usage", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const spendRun = and(ne(agentRuns.role, "judge"), inArray(agentRuns.status, [...TERMINAL_RUN_STATUSES]));
      const rows = await db(c, ctx)
        .select({
          stageId: agentRuns.stageId,
          agentProfileId: agentRuns.agentProfileId,
          runs: count(agentRuns.id),
          costUsd: sum(agentRuns.costUsd),
        })
        .from(agentRuns)
        .innerJoin(features, eq(features.id, agentRuns.featureId))
        .where(and(eq(features.projectId, projectId), spendRun))
        .groupBy(agentRuns.stageId, agentRuns.agentProfileId);

      // Runs that reported nothing are counted separately: three of the five
      // tools print no cost.
      const [silent] = await db(c, ctx)
        .select({ runs: count(agentRuns.id) })
        .from(agentRuns)
        .innerJoin(features, eq(features.id, agentRuns.featureId))
        .where(and(eq(features.projectId, projectId), spendRun, isNull(agentRuns.costUsd)));

      /**
       * Every card, so the page is a complete bill. count(id) FILTER (WHERE
       * cost_usd IS NULL) is zero on a left join miss: count skips the null
       * id.
       */
      const cards = await db(c, ctx)
        .select({
          featureId: features.id,
          title: features.title,
          runs: count(agentRuns.id),
          costUsd: sum(agentRuns.costUsd),
          runsWithoutCost: sql<number>`count(${agentRuns.id}) filter (where ${isNull(agentRuns.costUsd)})`,
        })
        .from(features)
        .leftJoin(agentRuns, and(eq(agentRuns.featureId, features.id), spendRun))
        .where(eq(features.projectId, projectId))
        .groupBy(features.id, features.title);

      /**
       * Swarm runs have no feature, so they are missing from the card rollup.
       * Grouped by swarm and split by tier, so the tiers are not added
       * together.
       */
      const swarmRows = await db(c, ctx)
        .select({
          swarmId: swarms.id,
          title: swarms.title,
          status: swarms.status,
          measuredUsd: swarms.spentMeasuredUsd,
          estimatedUsd: swarms.spentEstimatedUsd,
          assumedUsd: swarms.spentAssumedUsd,
          notionalUsd: swarms.spentNotionalUsd,
          runs: sql<number>`count(${agentRuns.id})`,
          runsWithoutCost: sql<number>`count(${agentRuns.id}) filter (where ${agentRuns.costUsd} is null)`,
        })
        .from(swarms)
        .leftJoin(
          agentRuns,
          and(eq(agentRuns.swarmId, swarms.id), inArray(agentRuns.status, [...TERMINAL_RUN_STATUSES])),
        )
        .where(eq(swarms.projectId, projectId))
        .groupBy(swarms.id, swarms.title, swarms.status)
        .orderBy(desc(swarms.createdAt));

      const totalUsd = rows.reduce((sum, row) => sum + Number(row.costUsd ?? 0), 0);
      return c.json({
        totalUsd,
        runsWithoutCost: Number(silent?.runs ?? 0),
        totalRuns: rows.reduce((sum, row) => sum + Number(row.runs), 0),
        byStage: rows.map((row) => ({
          stageId: row.stageId,
          agentProfileId: row.agentProfileId,
          runs: Number(row.runs),
          costUsd: Number(row.costUsd ?? 0),
        })),
        byFeature: cards.map((row) => ({
          featureId: row.featureId,
          title: row.title,
          runs: Number(row.runs),
          // sum() skips nulls, so null means nothing on the card reported a
          // figure, which is not $0.
          costUsd: row.costUsd === null ? null : Number(row.costUsd),
          runsWithoutCost: Number(row.runsWithoutCost),
        })),
        bySwarm: swarmRows.map((row) => ({
          swarmId: row.swarmId,
          title: row.title,
          status: row.status,
          runs: Number(row.runs),
          runsWithoutCost: Number(row.runsWithoutCost),
          measuredUsd: Number(row.measuredUsd),
          estimatedUsd: Number(row.estimatedUsd),
          assumedUsd: Number(row.assumedUsd),
          notionalUsd: Number(row.notionalUsd),
        })),
      });
    })
    /**
     * Cards completed over time, each counted at its latest completion while
     * still done. Buckets are generated in SQL, so an empty one is a zero.
     */
    .get(
      "/:id/completions",
      zValidator("query", z.object({ range: z.enum(COMPLETION_RANGES).default("1m") })),
      async (c) => {
        const projectId = c.req.param("id");
        if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
        const { range } = c.req.valid("query");
        const { unit, buckets } = completionWindows[range];
        // Unit and count come from the table above, never the request, so
        // they are safe to splice into interval literals.
        const step = sql.raw(`interval '1 ${unit}'`);
        const truncUnit = sql.raw(`'${unit}'`);
        const back = sql.raw(String(buckets - 1));
        const result = await db(c, ctx).execute(sql`
          select b.bucket as bucket, count(c.completed_at)::int as completed
          from generate_series(
            date_trunc(${truncUnit}, now()) - (${back} * ${step}),
            date_trunc(${truncUnit}, now()),
            ${step}
          ) as b(bucket)
          left join (
            select max(${featureEvents.at}) as completed_at
            from ${featureEvents}
            join ${features} on ${features.id} = ${featureEvents.featureId}
            where ${features.projectId} = ${projectId}
              and ${features.status} = 'done'
              and ${featureEvents.kind} = 'status_changed'
              and ${featureEvents.toStatus} = 'done'
            group by ${featureEvents.featureId}
          ) c on c.completed_at >= b.bucket and c.completed_at < b.bucket + ${step}
          group by b.bucket
          order by b.bucket
        `);
        const rows = result.rows as { bucket: Date; completed: number }[];
        return c.json({
          range,
          bucketUnit: unit,
          total: rows.reduce((sum, row) => sum + Number(row.completed), 0),
          buckets: rows.map((row) => ({
            start: new Date(row.bucket).toISOString(),
            completed: Number(row.completed),
          })),
        });
      },
    )
    /**
     * The Analytics page. `range` names a preset; `from` and `to` are UTC
     * dates, the last included. The queries live in project-analytics.ts.
     */
    .get(
      "/:id/analytics",
      zValidator(
        "query",
        z.object({ range: z.string().optional(), from: z.string().optional(), to: z.string().optional() }),
      ),
      async (c) => {
        const projectId = c.req.param("id");
        if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
        const resolved = resolveAnalyticsWindow(c.req.valid("query"));
        if ("error" in resolved) return c.json({ error: resolved.error }, 400);
        return c.json(await projectAnalytics(db(c, ctx), projectId, resolved.window));
      },
    )
    .get("/:id/pipeline", async (c) => {
      if (!(await canAccessProject(ctx, c, c.req.param("id")))) return c.json({ error: "not found" }, 404);
      const [pipeline] = await db(c, ctx)
        .select()
        .from(pipelines)
        .where(eq(pipelines.projectId, c.req.param("id")));
      if (!pipeline) return c.json({ error: "not found" }, 404);
      const stageRows = await db(c, ctx)
        .select()
        .from(stages)
        .where(eq(stages.pipelineId, pipeline.id))
        .orderBy(stages.position);
      return c.json({ ...pipeline, stages: stageRows });
    })
    .get("/:id/pipeline/export", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const [pipeline] = await db(c, ctx).select().from(pipelines).where(eq(pipelines.projectId, projectId));
      if (!pipeline) return c.json({ error: "not found" }, 404);

      const [stageRows, repoRows] = await Promise.all([
        db(c, ctx).select().from(stages).where(eq(stages.pipelineId, pipeline.id)).orderBy(asc(stages.position)),
        db(c, ctx).select().from(repositories).where(eq(repositories.projectId, projectId)).orderBy(asc(repositories.position)),
      ]);
      const usedIds = [...new Set(stageRows.map((s) => s.defaultAgentProfileId).filter((id): id is string => !!id))];
      const agentRows = usedIds.length
        ? await db(c, ctx).select().from(agentProfiles).where(inArray(agentProfiles.id, usedIds))
        : [];
      const nameById = new Map(agentRows.map((agent) => [agent.id, agent.name]));

      const file = {
        version: 1 as const,
        pipeline: {
          name: pipeline.name,
          stages: stageRows.map((stage) => ({
            name: stage.name,
            slug: stage.slug,
            description: stage.description ?? "",
            gate: stage.gateType,
            requirements: Array.isArray(stage.gateCriteria) ? stage.gateCriteria : [],
            createPr: stage.createPr,
            agent: stage.defaultAgentProfileId ? (nameById.get(stage.defaultAgentProfileId) ?? null) : null,
          })),
        },
        agents: agentRows.map((agent) => ({
          name: agent.name,
          tool: agent.cli,
          model: agent.model,
          skill: agent.skill ?? null,
          extraArgs: agent.extraArgs ?? [],
        })),
        repositories: repoRows
          .filter((repo) => repo.setupCommand || repo.testCommand)
          .map((repo) => ({ name: repo.name, setup: repo.setupCommand, test: repo.testCommand })),
      };
      const parsed = pipelineFile.safeParse(file);
      if (!parsed.success) {
        // Stored rows this format cannot express: the format is behind the
        // schema.
        return c.json({ error: "this pipeline cannot be exported yet; please report it" }, 500);
      }
      return c.text(writePipelineFile(parsed.data), 200, {
        "content-type": "application/yaml; charset=utf-8",
        "content-disposition": `attachment; filename="${slugForFile(pipeline.name)}-pipeline.yaml"`,
      });
    })
    /**
     * Applies a pipeline file. Stages are matched by slug and updated in
     * place. A stage left out is removed only when empty; otherwise the
     * import refuses.
     */
    .post("/:id/pipeline/import", async (c) => {
      const projectId = c.req.param("id");
      if (!(await canAccessProject(ctx, c, projectId))) return c.json({ error: "not found" }, 404);
      const membership = await getActiveOrganizationMembership(ctx, c);
      if (ctx.env.BENTO_MODE === "multi" && activeOrg(c) && !membership) {
        return c.json({ error: "not found" }, 404);
      }

      const parsed = parsePipelineFile(await c.req.text());
      if ("error" in parsed) return c.json({ error: parsed.error }, 400);
      const file = parsed.data;

      const [pipeline] = await db(c, ctx).select().from(pipelines).where(eq(pipelines.projectId, projectId));
      if (!pipeline) return c.json({ error: "not found" }, 404);

      // Agents first, because a stage cannot point at one that does not
      // exist. Matched by name, so a second import edits.
      const applied = await upsertAgentsFromFile(db(c, ctx), file.agents, {
        ownerId: actor(c),
        organizationId: membership?.organizationId ?? null,
      });
      if ("error" in applied) return c.json({ error: applied.error }, 400);
      const agentIdByName = applied.idsByName;

      const existingStages = await db(c, ctx)
        .select()
        .from(stages)
        .where(eq(stages.pipelineId, pipeline.id))
        .orderBy(asc(stages.position));
      const bySlug = new Map(existingStages.map((stage) => [stage.slug, stage]));
      const wanted = new Set(file.pipeline.stages.map((stage) => stage.slug));

      // Refused before anything is written.
      const doomed = existingStages.filter((stage) => !wanted.has(stage.slug));
      for (const stage of doomed) {
        const [{ held } = { held: 0 }] = await db(c, ctx)
          .select({ held: count(features.id) })
          .from(features)
          .where(eq(features.currentStageId, stage.id));
        if (Number(held) > 0) {
          return c.json(
            {
              error: `this file has no "${stage.name}" stage, and ${held} card${
                Number(held) === 1 ? " is" : "s are"
              } sitting in it. Move them first, or add that stage to the file.`,
            },
            409,
          );
        }
      }

      for (const [position, entry] of file.pipeline.stages.entries()) {
        const values = {
          name: entry.name,
          description: entry.description,
          gateType: entry.gate,
          gateCriteria: entry.requirements as unknown[],
          // Only when the file says: see pipelineFile's createPr.
          ...(entry.createPr !== undefined ? { createPr: entry.createPr } : {}),
          position,
          defaultAgentProfileId: entry.agent ? (agentIdByName.get(entry.agent) ?? null) : null,
        };
        const existing = bySlug.get(entry.slug);
        if (existing) {
          await db(c, ctx).update(stages).set(values).where(eq(stages.id, existing.id));
        } else {
          await db(c, ctx).insert(stages).values({ ...values, pipelineId: pipeline.id, slug: entry.slug });
        }
      }
      for (const stage of doomed) {
        await db(c, ctx).delete(stages).where(eq(stages.id, stage.id));
      }
      if (file.pipeline.name !== pipeline.name) {
        await db(c, ctx).update(pipelines).set({ name: file.pipeline.name }).where(eq(pipelines.id, pipeline.id));
      }

      // Repository commands, where a checkout of that name exists here.
      const repoRows = await db(c, ctx).select().from(repositories).where(eq(repositories.projectId, projectId));
      const skippedRepositories: string[] = [];
      for (const entry of file.repositories) {
        const target = repoRows.find((repo) => repo.name === entry.name);
        if (!target) {
          skippedRepositories.push(entry.name);
          continue;
        }
        await db(c, ctx)
          .update(repositories)
          .set({ setupCommand: entry.setup ?? null, testCommand: entry.test ?? null })
          .where(eq(repositories.id, target.id));
      }


      return c.json({
        stages: file.pipeline.stages.length,
        agents: file.agents.length,
        removedStages: doomed.map((stage) => stage.name),
        // Named rather than swallowed: the file can carry commands for
        // checkouts this project lacks.
        skippedRepositories,
      });
    });
}

function slugForFile(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "bento";
}
