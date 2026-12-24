import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DEFAULT_PULL_REQUEST_TEMPLATE, storedPullRequestTemplate } from "@bento/core";
import type { AppContext } from "./context.js";

/** Machine settings, read per run. An explicit environment variable pins a setting. */
export interface MachineSettings {
  shareAgentAuth: boolean;
  /** Who agent commits are attributed to. Empty means unset. */
  gitAuthorName: string;
  gitAuthorEmail: string;
  /** Whether stage write-ups go into pull requests. */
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
  if (sharing === undefined) return;
  await writeSettings(ctx, { ...(await readSettings(ctx)), shareAgentAuth: sharing });
  // An explicit CLI choice takes precedence over the inherited environment.
  ctx.env.BENTO_SHARE_AGENT_AUTH = undefined;
}

/** The environment variable wins, then the setting. */
export async function shouldShareAgentAuth(ctx: AppContext): Promise<boolean> {
  if (ctx.env.BENTO_SHARE_AGENT_AUTH !== undefined) return ctx.env.BENTO_SHARE_AGENT_AUTH;
  return (await readSettings(ctx)).shareAgentAuth;
}

export async function shouldIncludeStageNotes(ctx: AppContext): Promise<boolean> {
  return (await readSettings(ctx)).includeStageNotesInPr;
}

/** The template every pull request description follows: the saved one, else Bento's default. */
export async function pullRequestTemplateFor(ctx: AppContext): Promise<string> {
  return (await readSettings(ctx)).pullRequestTemplate ?? DEFAULT_PULL_REQUEST_TEMPLATE;
}
