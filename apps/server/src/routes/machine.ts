import os from "node:os";
import { Hono } from "hono";
import { MODEL_GUIDANCE, agentCli } from "@bento/core";
import { migrationStatus } from "@bento/db";
import type { AppContext } from "../context.js";
import { readHostFree } from "../disk-space.js";
import { remoteAccessEnabled } from "../env.js";
import { localLoginStatus } from "./settings.js";
import { toolAvailability } from "../tool-availability.js";

/**
 * `GET /api/machine`: what a client needs to know about the computer a local
 * server runs on, to show it beside the others it is connected to. Local mode
 * only: a shared server's host is nobody's business.
 */
export function machineRoutes(ctx: AppContext) {
  return new Hono().get("/", async (c) => {
    if (ctx.env.BENTO_MODE !== "local") return c.json({ error: "not found" }, 404);
    const driver = ctx.drivers.default;
    const tools = MODEL_GUIDANCE.filter((tool) => tool.cli !== "fake");
    const home = os.homedir();
    const [migrations, freeBytes, installed, logins] = await Promise.all([
      migrationStatus(ctx.pool).catch(() => null),
      readHostFree(ctx.env.BENTO_DATA_DIR).catch(() => null),
      toolAvailability(ctx, driver, tools.map((tool) => tool.binary)),
      Promise.all(
        tools.map((tool) => {
          const cli = agentCli.safeParse(tool.cli);
          return cli.success ? localLoginStatus(cli.data, home).catch(() => null) : null;
        }),
      ),
    ]);
    return c.json({
      version: ctx.version ?? null,
      migrations,
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      sandboxDriver: driver.provider,
      mode: ctx.env.BENTO_MODE,
      remoteAccess: remoteAccessEnabled(ctx.env),
      dataDirFreeBytes: freeBytes,
      agents: tools.map((tool, i) => ({
        cli: tool.cli,
        label: tool.label,
        // Null when the sandbox could not be asked, which is not "missing".
        installed: installed ? (installed[tool.binary] ?? false) : null,
        signedIn: logins[i]?.signedIn ?? false,
        detail: logins[i]?.detail ?? null,
      })),
    });
  });
}
