import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { DEFAULT_PULL_REQUEST_TEMPLATE, storedPullRequestTemplate } from "@bento/core";
import { organizationPolicies } from "@bento/db";
import type { AppContext } from "./context.js";

/**
 * Machine settings, read per run. Local mode only: an operator's logins must
 * never reach a tenant's sandbox. An explicit environment variable pins the
 * setting.
 */
export interface MachineSettings {
  shareAgentAuth: boolean;
  /** Who agent commits are attributed to. Empty means unset. */
  gitAuthorName: string;
  gitAuthorEmail: string;
  /** Whether stage write-ups go into pull requests (local mode's setting). */
  includeStageNotesInPr: boolean;
  /** The pull request description template. Null is Bento's default. */
  pullRequestTemplate: string | null;
}

const DEFAULTS: MachineSettings = {
  shareAgentAuth: false,
  gitAuthorName: "",
  gitAuthorEmail: "",
  includeStageNotesInPr: false,
  pullRequestTemplate: null,
};

type SettingsContext = Pick<AppContext, "env">;

function settingsPath(ctx: SettingsContext): string {
  return path.join(ctx.env.BENTO_DATA_DIR, "settings.json");
}

export async function readSettings(ctx: SettingsContext): Promise<MachineSettings> {
  try {
    const raw = await readFile(settingsPath(ctx), "utf8");
    const parsed = JSON.parse(raw) as Partial<MachineSettings>;
    return {
      shareAgentAuth: parsed.shareAgentAuth === true,
      gitAuthorName: typeof parsed.gitAuthorName === "string" ? parsed.gitAuthorName : "",
      gitAuthorEmail: typeof parsed.gitAuthorEmail === "string" ? parsed.gitAuthorEmail : "",
      includeStageNotesInPr: parsed.includeStageNotesInPr === true,
      pullRequestTemplate: typeof parsed.pullRequestTemplate === "string" ? storedPullRequestTemplate(parsed.pullRequestTemplate) : null,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function writeSettings(ctx: SettingsContext, next: MachineSettings): Promise<void> {
  await mkdir(ctx.env.BENTO_DATA_DIR, { recursive: true });
  await writeFile(settingsPath(ctx), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

/** Apply an explicit CLI choice before any workers start, keeping later edits effective. */
export async function applyInitialAgentAuthSharing(ctx: SettingsContext, sharing?: boolean): Promise<void> {
  if (ctx.env.BENTO_MODE === "multi" || sharing === undefined) return;
  await writeSettings(ctx, { ...(await readSettings(ctx)), shareAgentAuth: sharing });
  // An explicit CLI choice takes precedence over the inherited environment.
  ctx.env.BENTO_SHARE_AGENT_AUTH = undefined;
}

/** Never in multi mode. Otherwise the environment variable wins, then the setting. */
export async function shouldShareAgentAuth(ctx: AppContext): Promise<boolean> {
  if (ctx.env.BENTO_MODE === "multi") return false;
  if (ctx.env.BENTO_SHARE_AGENT_AUTH !== undefined) return ctx.env.BENTO_SHARE_AGENT_AUTH;
  return (await readSettings(ctx)).shareAgentAuth;
}

/** Per organization on a shared server, a machine setting locally. */
export async function shouldIncludeStageNotes(
  ctx: AppContext,
  organizationId: string | null,
): Promise<boolean> {
  if (organizationId) {
    const [row] = await ctx.db
      .select({ include: organizationPolicies.includeStageNotesInPr })
      .from(organizationPolicies)
      .where(eq(organizationPolicies.organizationId, organizationId))
      .limit(1);
    return row?.include === true;
  }
  if (ctx.env.BENTO_MODE === "multi") return false;
  return (await readSettings(ctx)).includeStageNotesInPr;
}

/** The template every pull request description follows: the team's, else Bento's default. */
export async function pullRequestTemplateFor(
  ctx: AppContext,
  organizationId: string | null,
): Promise<string> {
  if (organizationId) {
    const [row] = await ctx.db
      .select({ template: organizationPolicies.pullRequestTemplate })
      .from(organizationPolicies)
      .where(eq(organizationPolicies.organizationId, organizationId))
      .limit(1);
    return row?.template ?? DEFAULT_PULL_REQUEST_TEMPLATE;
  }
  if (ctx.env.BENTO_MODE === "multi") return DEFAULT_PULL_REQUEST_TEMPLATE;
  return (await readSettings(ctx)).pullRequestTemplate ?? DEFAULT_PULL_REQUEST_TEMPLATE;
}
