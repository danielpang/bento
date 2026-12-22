import { createHmac, timingSafeEqual } from "node:crypto";
import { zValidator } from "@hono/zod-validator";
import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { DEFAULT_PULL_REQUEST_TEMPLATE, PULL_REQUEST_TEMPLATE_MAX_CHARS, storedPullRequestTemplate } from "@bento/core";
import { githubInstallations, member, organizationPolicies } from "@bento/db";
import type { AppContext } from "../context.js";
import { actor, activeOrg } from "../middleware/actor.js";
import { tenantDb as db } from "../middleware/tenant.js";
import { githubConnectionFor } from "../github.js";
import { githubUserHeaders, linkedGitHubToken } from "../github-user.js";
import { pullRequestTemplateFor, readSettings, shouldIncludeStageNotes, writeSettings } from "../settings.js";
import { deferAfterCommit } from "../middleware/tenant.js";
import { captureGithubConnected } from "../onboarding-analytics.js";

type InstallState = { userId: string; organizationId: string; expiresAt: number };

export function githubRoutes(ctx: AppContext) {
  const routes = new Hono();

  /**
   * Whether GitHub is reachable, answered in every mode so "no GitHub App"
   * differs from a failed check. `canPublish` is true for a saved token too.
   */
  routes.get("/status", async (c) => {
    const membership = await currentMembership(ctx, c);
    const organizationId = membership?.organizationId ?? null;
    const [installation] = organizationId
      ? await db(c, ctx)
          .select({
            accountLogin: githubInstallations.accountLogin,
            accountType: githubInstallations.accountType,
          })
          .from(githubInstallations)
          .where(eq(githubInstallations.organizationId, organizationId))
          .limit(1)
      : [];
    return c.json({
      configured: Boolean(ctx.githubApp && ctx.env.GITHUB_APP_SLUG),
      connected: Boolean(installation),
      canPublish: Boolean(await githubConnectionFor(ctx, organizationId, db(c, ctx))),
      canManage: membership ? canManage(membership.role) : false,
      installation: installation ?? null,
      // Installing needs the caller's own GitHub identity, so the console
      // must know before offering the button. Read from the database: this
      // runs on every open.
      identityLinked: await hasLinkedIdentity(ctx, actor(c)),
      // Whether attaching one is possible here: GitHub sign in is configured
      // separately from the App.
      canLinkIdentity: Boolean(
        ctx.env.BENTO_MODE === "multi" && ctx.env.GITHUB_CLIENT_ID && ctx.env.GITHUB_CLIENT_SECRET,
      ),
    });
  });

  /** What Bento puts into a pull request. One route in both modes. */
  routes.get("/settings", async (c) => {
    const membership = await currentMembership(ctx, c);
    const organizationId = membership?.organizationId ?? null;
    return c.json({
      includeStageNotesInPr: await shouldIncludeStageNotes(ctx, organizationId),
      pullRequestTemplate: await pullRequestTemplateFor(ctx, organizationId),
      defaultPullRequestTemplate: DEFAULT_PULL_REQUEST_TEMPLATE,
      // A shared server settles this per organization, so a member who cannot
      // manage it sees it read only.
      canManage: membership ? canManage(membership.role) : ctx.env.BENTO_MODE !== "multi",
    });
  });

  routes.patch(
    "/settings",
    zValidator(
      "json",
      z.object({
        includeStageNotesInPr: z.boolean().optional(),
        /** Null or empty puts Bento's default back. */
        pullRequestTemplate: z.string().max(PULL_REQUEST_TEMPLATE_MAX_CHARS).nullable().optional(),
      }),
    ),
    async (c) => {
      const input = c.req.valid("json");
      const changes = {
        ...(input.includeStageNotesInPr !== undefined ? { includeStageNotesInPr: input.includeStageNotesInPr } : {}),
        ...(input.pullRequestTemplate !== undefined
          ? { pullRequestTemplate: storedPullRequestTemplate(input.pullRequestTemplate) }
          : {}),
      };
      const membership = await currentMembership(ctx, c);
      if (membership) {
        if (!canManage(membership.role)) return c.json({ error: "organization admin required" }, 403);
        const [row] = await db(c, ctx)
          .insert(organizationPolicies)
          .values({ organizationId: membership.organizationId, ...changes })
          .onConflictDoUpdate({
            target: organizationPolicies.organizationId,
            set: { ...changes, updatedAt: new Date() },
          })
          .returning();
        return c.json({
          includeStageNotesInPr: row?.includeStageNotesInPr ?? false,
          pullRequestTemplate: row?.pullRequestTemplate ?? DEFAULT_PULL_REQUEST_TEMPLATE,
        });
      }
      if (ctx.env.BENTO_MODE === "multi") return c.json({ error: "not found" }, 404);
      const next = { ...(await readSettings(ctx)), ...changes };
      await writeSettings(ctx, next);
      return c.json({
        includeStageNotesInPr: next.includeStageNotesInPr,
        pullRequestTemplate: next.pullRequestTemplate ?? DEFAULT_PULL_REQUEST_TEMPLATE,
      });
    },
  );

  routes.post("/install", async (c) => {
    const membership = await currentMembership(ctx, c);
    if (!membership) return c.json({ error: "not found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "organization admin required" }, 403);
    if (!ctx.githubApp || !ctx.env.GITHUB_APP_SLUG || !ctx.env.BENTO_SECRET_KEY) {
      return c.json({ error: "GitHub App installation is not configured" }, 503);
    }
    const state = signState(
      {
        userId: actor(c),
        organizationId: membership.organizationId,
        expiresAt: Date.now() + 10 * 60_000,
      },
      ctx.env.BENTO_SECRET_KEY,
    );
    const url = new URL(`https://github.com/apps/${ctx.env.GITHUB_APP_SLUG}/installations/new`);
    url.searchParams.set("state", state);
    return c.json({ url: url.toString() });
  });

  /**
   * Where GitHub sends the browser after an install. Always a redirect, never
   * JSON: the console reads the outcome off the query string.
   */
  routes.get("/callback", async (c) => {
    if (!ctx.githubApp || !ctx.env.BENTO_SECRET_KEY) return outcome(c, "unconfigured");
    const state = verifyState(c.req.query("state"), ctx.env.BENTO_SECRET_KEY);
    const installationId = c.req.query("installation_id");
    if (!state || !installationId || state.expiresAt < Date.now() || state.userId !== actor(c)) {
      return outcome(c, "invalid");
    }
    if (activeOrg(c) !== state.organizationId) return outcome(c, "organization");
    const membership = await membershipFor(ctx, c, state.organizationId);
    if (!membership || !canManage(membership.role)) return outcome(c, "denied");
    const refusal = await installationRefusal(ctx, actor(c), installationId);
    if (refusal) return outcome(c, refusalOutcome(refusal));

    await bindInstallation(ctx, c, state.organizationId, installationId);
    const userId = actor(c);
    deferAfterCommit(c, async () => {
      captureGithubConnected(ctx.analytics, { userId, organizationId: state.organizationId, method: "app" });
    });
    return outcome(c, "connected");
  });

  /**
   * Installations of this App the user could connect. For an install GitHub
   * turned into a request and an owner approved after the signed state
   * expired.
   */
  routes.get("/installations", async (c) => {
    const membership = await currentMembership(ctx, c);
    if (!membership) return c.json({ error: "not found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "organization admin required" }, 403);
    if (!ctx.githubApp || !ctx.env.GITHUB_APP_ID) {
      return c.json({ error: "GitHub App installation is not configured" }, 503);
    }
    const appId = Number(ctx.env.GITHUB_APP_ID);
    const identity = await githubIdentity(ctx, actor(c));
    // No GitHub identity is the ordinary state of an email and password
    // account, not an error, so the answer is an empty list.
    if (identity.state !== "linked") return c.json([]);
    const rows = identity.installations
      // Only this App's installations: the user's token sees every app they
      // have anywhere.
      .filter((row) => row.appId === appId)
      .map((row) => ({
        installationId: String(row.id),
        accountLogin: row.accountLogin,
        accountType: row.accountType,
      }));
    return c.json(rows);
  });

  routes.post(
    "/connect",
    zValidator("json", z.object({ installationId: z.string().regex(/^\d+$/) })),
    async (c) => {
      const { installationId } = c.req.valid("json");
      const membership = await currentMembership(ctx, c);
      if (!membership) return c.json({ error: "not found" }, 404);
      if (!canManage(membership.role)) return c.json({ error: "organization admin required" }, 403);
      if (!ctx.githubApp) return c.json({ error: "GitHub App installation is not configured" }, 503);
      // The callback's proof: the user's own GitHub identity must see this
      // installation, or an admin could bind another organization's by
      // guessing ids.
      const refusal = await installationRefusal(ctx, actor(c), installationId);
      if (refusal) return c.json({ error: refusalMessage(refusal), code: refusalCode(refusal) }, 403);
      await bindInstallation(ctx, c, membership.organizationId, installationId);
      const userId = actor(c);
      deferAfterCommit(c, async () => {
        captureGithubConnected(ctx.analytics, { userId, organizationId: membership.organizationId, method: "app" });
      });
      return c.json({ ok: true });
    },
  );

  routes.get("/repositories", async (c) => {
    const membership = await currentMembership(ctx, c);
    if (!membership) return c.json({ error: "not found" }, 404);
    const [installation] = await db(c, ctx)
      .select({ installationId: githubInstallations.installationId })
      .from(githubInstallations)
      .where(eq(githubInstallations.organizationId, membership.organizationId))
      .limit(1);
    if (!installation || !ctx.githubApp) return c.json({ error: "connect the GitHub App first" }, 409);
    return c.json(await ctx.githubApp.forInstallation(installation.installationId).listRepositories());
  });

  routes.delete("/installation", async (c) => {
    const membership = await currentMembership(ctx, c);
    if (!membership) return c.json({ error: "not found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "organization admin required" }, 403);
    await db(c, ctx)
      .delete(githubInstallations)
      .where(eq(githubInstallations.organizationId, membership.organizationId));
    return c.json({ ok: true });
  });

  return routes;
}

async function currentMembership(ctx: AppContext, c: Parameters<typeof actor>[0]) {
  const organizationId = activeOrg(c);
  return organizationId ? membershipFor(ctx, c, organizationId) : null;
}

/** Binds an installation. Shared by the callback and the adopt-existing path. */
async function bindInstallation(
  ctx: AppContext,
  c: Parameters<typeof actor>[0],
  organizationId: string,
  installationId: string,
): Promise<void> {
  if (!ctx.githubApp) throw new Error("bindInstallation requires a configured GitHub App");
  const installation = await ctx.githubApp.installation(installationId);
  await db(c, ctx)
    .insert(githubInstallations)
    .values({
      organizationId,
      installationId: installation.id,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      installedBy: actor(c),
    })
    .onConflictDoUpdate({
      target: githubInstallations.organizationId,
      set: {
        installationId: installation.id,
        accountLogin: installation.accountLogin,
        accountType: installation.accountType,
        installedBy: actor(c),
        updatedAt: new Date(),
      },
    });
}

async function membershipFor(ctx: AppContext, c: Parameters<typeof actor>[0], organizationId: string) {
  const [row] = await db(c, ctx)
    .select({ organizationId: member.organizationId, role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, organizationId), eq(member.userId, actor(c))))
    .limit(1);
  return row ?? null;
}

function canManage(role: string): boolean {
  return role === "owner" || role === "admin";
}

function signState(payload: InstallState, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function verifyState(value: string | undefined, secret: string): InstallState | null {
  if (!value) return null;
  const [body, provided] = value.split(".");
  if (!body || !provided) return null;
  const expected = createHmac("sha256", secret).update(body).digest();
  let actual: Buffer;
  try {
    actual = Buffer.from(provided, "base64url");
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<InstallState>;
    return typeof parsed.userId === "string"
      && typeof parsed.organizationId === "string"
      && typeof parsed.expiresAt === "number"
      ? parsed as InstallState
      : null;
  } catch {
    return null;
  }
}

type AccessibleInstallation = {
  id: number;
  appId: number | null;
  accountLogin: string | null;
  accountType: string | null;
};

/**
 * No GitHub account attached, a token GitHub no longer accepts, or the
 * installations the account sees.
 */
type GitHubIdentity =
  | { state: "linked"; installations: AccessibleInstallation[] }
  | { state: "missing" }
  | { state: "stale" };

type Refusal = "missing" | "stale" | "unseen";

/** Whether a GitHub account is attached at all, without asking GitHub. */
async function hasLinkedIdentity(ctx: AppContext, userId: string): Promise<boolean> {
  return Boolean(await linkedGitHubToken(ctx, userId));
}

/**
 * The installations the user's GitHub identity can reach. Seeing one is the
 * proof that allows binding it.
 */
async function githubIdentity(ctx: AppContext, userId: string): Promise<GitHubIdentity> {
  const token = await linkedGitHubToken(ctx, userId);
  if (!token) return { state: "missing" };

  const found: AccessibleInstallation[] = [];
  for (let page = 1; page <= 10; page += 1) {
    const response = await fetch(`https://api.github.com/user/installations?per_page=100&page=${page}`, {
      headers: githubUserHeaders(token),
    });
    // Only 401 means the stored token is no longer an identity (revoked or
    // expired). A 403 can be rate limiting, and must not tell someone to
    // reconnect.
    if (response.status === 401) return { state: "stale" };
    // Any other failure keeps the pages that did arrive. Logged, because the
    // console cannot tell it from an account with no installations.
    if (!response.ok) {
      console.warn(`[github] /user/installations answered ${response.status} for user ${userId}`);
      break;
    }
    const body = (await response.json()) as {
      installations?: { id: number; app_id?: number; account?: { login?: string; type?: string } }[];
    };
    const rows = body.installations ?? [];
    for (const row of rows) {
      found.push({
        id: row.id,
        appId: row.app_id ?? null,
        accountLogin: row.account?.login ?? null,
        accountType: row.account?.type ?? null,
      });
    }
    if (rows.length < 100) break;
  }
  return { state: "linked", installations: found };
}

async function installationRefusal(
  ctx: AppContext,
  userId: string,
  installationId: string,
): Promise<Refusal | null> {
  const identity = await githubIdentity(ctx, userId);
  if (identity.state !== "linked") return identity.state;
  return identity.installations.some((row) => String(row.id) === installationId) ? null : "unseen";
}

function refusalMessage(refusal: Refusal): string {
  if (refusal === "missing") {
    return "connect your GitHub account to Bento first, under Settings, GitHub";
  }
  if (refusal === "stale") {
    return "your GitHub account is no longer connected to Bento; connect it again under Settings, GitHub";
  }
  return "connect a GitHub account that can manage this installation";
}

/** Machine readable twin of the message, so a client can act on it. */
function refusalCode(refusal: Refusal): string {
  if (refusal === "missing") return "GITHUB_IDENTITY_MISSING";
  if (refusal === "stale") return "GITHUB_IDENTITY_STALE";
  return "GITHUB_INSTALLATION_NOT_VISIBLE";
}

type Outcome = "connected" | "invalid" | "organization" | "denied" | "unconfigured" | "identity" | "stale" | "unseen";

/** Redirects to the console with the outcome. */
function outcome(c: Parameters<typeof actor>[0], result: Outcome) {
  return c.redirect(`/?github=${result}`);
}

function refusalOutcome(refusal: Refusal): Outcome {
  return refusal === "missing" ? "identity" : refusal;
}
