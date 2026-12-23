import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { getAdapter } from "@bento/agents";
import { agentCli } from "@bento/core";
import type { AppContext } from "../context.js";
import { readSettings, writeSettings, shouldShareAgentAuth } from "../settings.js";
import { installBrowse } from "../browse-install.js";
import { browseCommand, browserSetup, connectBrowse } from "../orchestrator/browser-access.js";
import { gitIdentityEnv, localAgentAuthEnv } from "../orchestrator/agent-auth.js";
import {
  cleanPickedPath,
  folderPickerCommand,
  runPicker,
  type PickerCommand,
  type PickRunner,
} from "../folder-picker.js";

const run = promisify(execFile);

const patchSettings = z.object({
  shareAgentAuth: z.boolean().optional(),
  /** Blank clears it, which falls back to this machine's git config. */
  gitAuthorName: z.string().max(200).optional(),
  gitAuthorEmail: z.string().max(320).optional(),
});

/** Machine settings. Local mode only: an operator's logins must never reach a tenant. */
/**
 * Whether the request's Host is a loopback name. Guards the folder dialog
 * against remote browsers and DNS rebinding.
 */
export function isLoopbackHost(url: string): boolean {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
}

export function settingsRoutes(
  ctx: AppContext,
  picker: {
    command?: () => Promise<PickerCommand | null>;
    run?: PickRunner;
    inContainer?: () => Promise<boolean>;
  } = {},
) {
  const localOnly = ctx.env.BENTO_MODE !== "multi";
  const pickerCommand = picker.command ?? (() => folderPickerCommand());
  const pick = picker.run ?? runPicker;
  const inContainer = picker.inContainer ?? runsInContainer;
  /** One dialog at a time: a second would stack behind the first. */
  let picking = false;

  return new Hono()
    /**
     * The setting, plus this machine's agent logins. A config directory alone
     * is not proof of a usable login.
     */
    .get("/", async (c) => {
      if (!localOnly) return c.json({ mode: "multi", shareAgentAuth: false, logins: [] });
      const settings = await readSettings(ctx);
      const home = homedir();

      const logins = await Promise.all(
        agentCli.options.filter((cli) => cli !== "fake").map((cli) => localLoginStatus(cli, home)),
      );

      const identity = await gitIdentityEnv(ctx);
      return c.json({
        mode: "local",
        shareAgentAuth: await shouldShareAgentAuth(ctx),
        gitAuthorName: settings.gitAuthorName,
        gitAuthorEmail: settings.gitAuthorEmail,
        /** What a commit would say: git config stands in for a blank setting. */
        gitIdentity: identity.GIT_AUTHOR_NAME
          ? { name: identity.GIT_AUTHOR_NAME, email: identity.GIT_AUTHOR_EMAIL ?? "" }
          : null,
        /** Set by the environment, so this route cannot change it. */
        pinnedByEnv: ctx.env.BENTO_SHARE_AGENT_AUTH !== undefined,
        logins,
        /** A containerised server has no machine login to share. */
        canShareMachineLogin: !(await runsInContainer()),
        claude: await claudeAuthStatus(),
      });
    })
    .patch("/", zValidator("json", patchSettings), async (c) => {
      if (!localOnly) {
        return c.json({ error: "machine settings do not apply to a shared server" }, 400);
      }
      const body = c.req.valid("json");
      const current = await readSettings(ctx);
      const next = {
        ...current,
        ...(body.shareAgentAuth !== undefined ? { shareAgentAuth: body.shareAgentAuth } : {}),
        ...(body.gitAuthorName !== undefined ? { gitAuthorName: body.gitAuthorName.trim() } : {}),
        ...(body.gitAuthorEmail !== undefined ? { gitAuthorEmail: body.gitAuthorEmail.trim() } : {}),
      };
      await writeSettings(ctx, next);
      return c.json({ ...next, shareAgentAuth: await shouldShareAgentAuth(ctx) });
    })
    /** Whether Browse can open a folder dialog here: local mode only. */
    .get("/disk-space", async (c) => {
      if (!localOnly || !ctx.diskSpace) return c.json({ error: "not found" }, 404);
      const status = await ctx.diskSpace.check();
      return c.json({ warning: status?.warning ?? null });
    })
    /** What this computer has for letting agents use a browser. */
    .get("/browser", async (c) => {
      if (!localOnly) return c.json({ error: "not found" }, 404);
      return c.json(await browserSetup(ctx));
    })
    /** Installs Browse if it is missing, then opens the page that connects its extension. */
    .post("/browser/connect", async (c) => {
      if (!localOnly || !isLoopbackHost(c.req.url)) return c.json({ error: "not found" }, 404);
      // A cross-origin page can post a form without a preflight, but not JSON.
      if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) return c.json({ error: "send JSON" }, 415);
      try {
        await connectBrowse((await browseCommand()) ?? (await installBrowse(ctx.env.BENTO_DATA_DIR)));
      } catch (err) {
        return c.json({ error: `Could not set up Browse: ${err instanceof Error ? err.message : String(err)}` }, 502);
      }
      return c.json(await browserSetup(ctx));
    })
    .get("/folder-picker", async (c) => {
      if (!localOnly || !isLoopbackHost(c.req.url) || (await inContainer())) return c.json({ available: false });
      return c.json({ available: (await pickerCommand()) !== null });
    })
    .post("/folder-picker", async (c) => {
      if (!localOnly || !isLoopbackHost(c.req.url) || (await inContainer())) return c.json({ error: "not found" }, 404);
      // Checked by hand: the JSON validator accepts a form post as an empty
      // object, and a cross-origin page can send a form without a preflight.
      if (!/^application\/json\b/i.test(c.req.header("content-type") ?? "")) {
        return c.json({ error: "send JSON" }, 415);
      }
      const command = await pickerCommand();
      if (!command) return c.json({ error: "this machine has no folder dialog to open" }, 404);
      if (picking) return c.json({ error: "a folder dialog is already open" }, 409);
      picking = true;
      try {
        const result = await pick(command);
        return c.json({ path: result.cancelled ? null : cleanPickedPath(result.stdout) });
      } catch (err) {
        return c.json({ error: `Could not open the folder dialog: ${err instanceof Error ? err.message : String(err)}` }, 500);
      } finally {
        picking = false;
      }
    });
}

export async function localLoginStatus(
  cli: Parameters<typeof getAdapter>[0],
  home: string,
  readAuth = localAgentAuthEnv,
): Promise<{ cli: string; signedIn: boolean; detail: string }> {
  const adapter = getAdapter(cli);
  if (cli === "cursor" || cli === "claude-code") {
    const signedIn = Object.keys(await readAuth(adapter)).length > 0;
    return {
      cli,
      signedIn,
      detail: signedIn ? "Ready to share" : "Sign in again or set an API key",
    };
  }
  const present = await Promise.all(
    (adapter.configPaths ?? []).map(async (relative) => {
      try {
        await access(path.join(home, relative));
        return true;
      } catch {
        return false;
      }
    }),
  );
  return {
    cli,
    signedIn: false,
    detail: present.some(Boolean) ? "Configuration found; sign-in unverified" : "Not configured",
  };
}

/** Whether this process runs in a container. Any one signal is enough. Cached. */
let containerCheck: Promise<boolean> | null = null;

export function runsInContainer(): Promise<boolean> {
  containerCheck ??= (async () => {
    // Only Linux can be a container here.
    if (process.platform !== "linux") return false;
    for (const marker of ["/.dockerenv", "/run/.containerenv"]) {
      try {
        await access(marker);
        return true;
      } catch {
      }
    }
    try {
      const { readFile } = await import("node:fs/promises");
      const cgroup = await readFile("/proc/1/cgroup", "utf8");
      return /docker|containerd|kubepods|libpod/.test(cgroup);
    } catch {
      // No procfs is not evidence either way. Treated as a host: hiding a
      // working control is worse than showing an inert one.
      return false;
    }
  })();
  return containerCheck;
}

/** Claude Code's own report of its sign in. Undefined when it says nothing usable. */
async function claudeAuthStatus(): Promise<{ loggedIn: boolean; subscriptionType?: string; email?: string } | null> {
  try {
    const { stdout } = await run("claude", ["auth", "status"], { timeout: 5_000 });
    const parsed = JSON.parse(stdout) as { loggedIn?: boolean; subscriptionType?: string; email?: string };
    if (typeof parsed.loggedIn !== "boolean") return null;
    return {
      loggedIn: parsed.loggedIn,
      ...(parsed.subscriptionType ? { subscriptionType: parsed.subscriptionType } : {}),
      ...(parsed.email ? { email: parsed.email } : {}),
    };
  } catch {
    return null;
  }
}
