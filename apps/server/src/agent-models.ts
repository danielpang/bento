import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_GUIDANCE, providersForCli, type AgentCli, type CatalogModel, type CatalogProvider } from "@bento/core";
import { agentToolchainScript, toolchainBinaries } from "@bento/sandbox";

/**
 * Which models a coding agent can run, asked of the agent's own CLI.
 *
 * The catalog is a snapshot of models.dev and trails releases by days or
 * weeks, so a model a CLI already serves (GPT-6.3 Astra in Codex the day
 * it shipped) could not be picked. T3 Code and Paseo ask the CLI, and so
 * does this: Claude Code's control protocol answers `initialize` with the
 * models it offers, Codex's app server answers `model/list`, and opencode
 * and pi print theirs. Each answer replaces the catalog's list for the
 * provider the CLI itself serves; the providers Bento routes a tool to
 * (OpenRouter, Ollama, Vercel AI Gateway) keep the catalog's list, since
 * the CLI knows nothing of them. A tool with no way to list its models
 * (Cursor, pool, dsh, Antigravity, Muse, fx) is the catalog alone.
 *
 * Only on a local server whose agents run as processes on this machine
 * (the local process driver), because only there is the CLI asked the
 * one a run gets. Docker runs whichever version the toolchain installed
 * in the image, and a hosted server's agents live in sandboxes it cannot
 * ask without starting one, so both serve the catalog.
 *
 * Asked at most once a day per tool (`MODEL_LIST_TTL_MS`), because each
 * answer costs a process start; a failed answer is retried after
 * `FAILED_LIST_TTL_MS`, so a CLI installed a minute ago is not hidden for
 * a day.
 */

export const MODEL_LIST_TTL_MS = 24 * 60 * 60 * 1000;
export const FAILED_LIST_TTL_MS = 10 * 60 * 1000;
/** A refresh a person asked for, at most this often per tool. */
const REFRESH_MIN_MS = 60 * 1000;
const PROBE_TIMEOUT_MS = 20_000;

export interface AgentModels {
  cli: string;
  /** "cli" when the tool answered, "catalog" when its list is the snapshot. */
  source: "cli" | "catalog";
  /** When the CLI was asked, as an ISO time; absent for the catalog. */
  refreshedAt?: string;
  /** The providers this tool reaches, with the models each offers. */
  providers: CatalogProvider[];
}

/** One model a CLI said it serves, under the provider it named. */
export interface ListedModel {
  provider: string;
  id: string;
  name?: string;
}

/** Runs a CLI, feeds it lines, and resolves with its stdout lines once `done` says so. */
export type Probe = (
  binary: string,
  args: readonly string[],
  input: readonly string[],
  done: (lines: readonly string[]) => boolean,
) => Promise<string[]>;

interface Lister {
  args: readonly string[];
  input: readonly string[];
  done: (lines: readonly string[]) => boolean;
  parse: (lines: readonly string[]) => ListedModel[];
}

const isJson = (line: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(line) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Claude Code: the control protocol's `initialize` reply lists the models
 * the CLI offers (`/model`), each an alias with the id it resolves to.
 * Verified on Claude Code 3.x: no sign in is needed to answer it. No
 * settings or MCP servers are loaded, so the probe starts nothing.
 */
export function parseClaudeCodeModels(lines: readonly string[]): ListedModel[] {
  for (const line of lines) {
    const message = isJson(line);
    if (message?.type !== "control_response") continue;
    const reply = (message.response as { response?: { models?: unknown } } | undefined)?.response;
    const models = (Array.isArray(reply?.models) ? reply.models : []) as {
      value?: string;
      resolvedModel?: string;
      displayName?: string;
      description?: string;
    }[];
    const listed: ListedModel[] = [];
    const add = (id: string | undefined, name: string | undefined) => {
      if (!id || id === "default" || listed.some((m) => m.id === id)) return;
      listed.push({ provider: "anthropic", id, ...(name ? { name: claudeName(name) } : {}) });
    };
    // The "default" alias is named "Default (recommended)", which says
    // nothing about the model, so every named entry goes first.
    for (const entry of models) {
      if (entry.value !== "default") add(entry.resolvedModel ?? entry.value, entry.displayName);
    }
    // A default no named entry covers is named by its description
    // ("Fable 5.2 · For your toughest challenges").
    const fallback = models.find((entry) => entry.value === "default");
    if (fallback) add(fallback.resolvedModel, fallback.description?.split(" · ")[0]);
    return listed;
  }
  return [];
}

/** "Opus 5.5" as the CLI says it; the console names it "Claude Opus 5.5" like the catalog. */
function claudeName(name: string): string {
  return /^claude\b/i.test(name) ? name : `Claude ${name}`;
}

/**
 * Codex: the app server's `model/list`, after its `initialize` handshake.
 * Verified on codex 0.177: it answers without a sign in, listing the
 * models the installed version serves, newest first. Hidden ones are left
 * out, as Codex's own picker does.
 */
export function parseCodexModels(lines: readonly string[]): ListedModel[] {
  for (const line of lines) {
    const message = isJson(line);
    if (message?.id !== 2) continue;
    const data = (message.result as { data?: unknown } | undefined)?.data;
    if (!Array.isArray(data)) return [];
    return (data as { id?: string; model?: string; displayName?: string; hidden?: boolean }[])
      .filter((m) => !m.hidden && (m.model ?? m.id))
      .map((m) => ({ provider: "openai", id: (m.model ?? m.id)!, ...(m.displayName ? { name: codexName(m.displayName) } : {}) }));
  }
  return [];
}

/** "GPT-6.3-Astra" as Codex says it reads better as "GPT-6.3 Astra". */
function codexName(name: string): string {
  return name.replace(/^(GPT-[\d.]+)-/, "$1 ");
}

/** opencode: `opencode models` prints one `provider/model` per line. */
export function parseOpencodeModels(lines: readonly string[]): ListedModel[] {
  return lines.flatMap((line) => {
    const match = /^([a-z0-9][\w.-]*)\/(\S+)$/i.exec(line.trim());
    return match ? [{ provider: match[1]!, id: match[2]! }] : [];
  });
}

/** pi: `pi --list-models` prints a table, provider then model in the first two columns. */
export function parsePiModels(lines: readonly string[]): ListedModel[] {
  return lines.flatMap((line) => {
    const [provider, id] = line.trim().split(/\s+/);
    if (!provider || !id || provider === "provider") return [];
    return [{ provider, id }];
  });
}

const LISTERS: Record<string, Lister> = {
  "claude-code": {
    args: ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--setting-sources", ""],
    input: [JSON.stringify({ type: "control_request", request_id: "bento-models", request: { subtype: "initialize" } })],
    done: (lines) => lines.some((line) => line.includes('"control_response"')),
    parse: parseClaudeCodeModels,
  },
  codex: {
    args: ["app-server"],
    input: [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "bento", version: "1" }, capabilities: null } }),
      JSON.stringify({ jsonrpc: "2.0", method: "initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "model/list", params: {} }),
    ],
    done: (lines) => lines.some((line) => isJson(line)?.id === 2),
    parse: parseCodexModels,
  },
  opencode: { args: ["models"], input: [], done: () => false, parse: parseOpencodeModels },
  pi: { args: ["--list-models"], input: [], done: () => false, parse: parsePiModels },
};

/** Providers Bento points a tool at, rather than ones the tool serves itself. */
const ROUTED_PROVIDERS = new Set(["openrouter", "ollama", "vercel"]);

/** Whether this tool can be asked for its models at all. */
export function canListModels(cli: string): boolean {
  return cli in LISTERS;
}

/**
 * The toolchain script for the CLIs that can be listed, and only those.
 * The server image runs it when it is built for a hosted deployment
 * (infra/docker/Dockerfile, `MODEL_LISTER_CLIS`), so a hosted server can
 * ask the same CLIs its sandboxes install, by the same installers,
 * without starting a sandbox to do it.
 */
export function modelListerToolchainScript(): string {
  return agentToolchainScript(toolchainBinaries(Object.keys(LISTERS) as AgentCli[]));
}

/**
 * The catalog's providers for a tool, with each provider the CLI listed
 * models for replaced by that list. A provider the CLI listed nothing for
 * keeps the catalog's models: Claude Code says nothing of OpenRouter.
 */
export function mergeListed(cli: string, listed: readonly ListedModel[]): CatalogProvider[] {
  return providersForCli(cli).map((provider) => {
    // Bento's routes keep Bento's list: what opencode or pi print for
    // them comes from this machine's own config, not from what a run gets.
    if (ROUTED_PROVIDERS.has(provider.id)) return provider;
    const own = listed.filter((m) => m.provider === provider.id);
    if (own.length === 0) return provider;
    const models: CatalogModel[] = [];
    for (const m of own) {
      if (models.some((existing) => existing.id === m.id)) continue;
      const known = provider.models.find((k) => k.id === m.id);
      models.push(known ? { ...known, ...(m.name && !known.name ? { name: m.name } : {}) } : { id: m.id, name: m.name ?? m.id });
    }
    return { ...provider, models };
  });
}

/**
 * Runs the CLI on this machine through a login shell, as the local
 * process driver does, because that is where agent installers put
 * themselves. The binary and its arguments are arguments to the shell,
 * never part of its script.
 *
 * Local mode hands the CLI this process's environment, because there it
 * is the user's, and their sign in and settings are what a run sees.
 * A hosted server (`isolated`) gives it a PATH and an empty home and
 * nothing else: its environment holds the database URL and the
 * deployment's secrets, and a vendor CLI listing model names needs none
 * of them. The home is made for the one ask and removed after it.
 */
export function hostProbe(options: { isolated?: boolean } = {}): Probe {
  return (binary, args, input, done) =>
    new Promise((resolve, reject) => {
      const home = options.isolated ? mkdtempSync(join(tmpdir(), "bento-models-")) : undefined;
      const env = home ? { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin", HOME: home, LANG: "C.UTF-8" } : process.env;
      const child = spawn("sh", ["-lc", 'exec "$0" "$@"', binary, ...args], { stdio: ["pipe", "pipe", "ignore"], env });
      const lines: string[] = [];
      let buffer = "";
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        if (home) rmSync(home, { recursive: true, force: true });
        if (error && lines.length === 0) reject(error);
        else resolve(lines);
      };
      const timer = setTimeout(() => finish(new Error(`${binary} did not list its models in time`)), PROBE_TIMEOUT_MS);
      child.on("error", (error) => finish(error));
      // A CLI that is missing or exits early closes its stdin under the
      // writes below; unheard, that EPIPE would take the server down.
      child.stdin.on("error", () => finish());
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buffer += chunk;
        const parts = buffer.split("\n");
        buffer = parts.pop() ?? "";
        lines.push(...parts);
        if (done(lines)) finish();
      });
      child.on("close", (code) => {
        if (buffer) lines.push(buffer);
        finish(code === 0 || lines.length > 0 ? undefined : new Error(`${binary} exited ${code}`));
      });
      // A protocol CLI keeps reading after its answer, so stdin stays open
      // until the answer arrives and the process is killed.
      for (const line of input) child.stdin.write(`${line}\n`);
      if (input.length === 0) child.stdin.end();
    });
}

interface Entry {
  /** When the CLI was last asked. */
  at: number;
  ok: boolean;
  /** What the CLI last listed successfully, kept through a failed ask. */
  listed?: ListedModel[];
  listedAt?: number;
}

/** The lists, per tool, for this process. */
export class AgentModelLists {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Map<string, Promise<Entry>>();

  constructor(
    private readonly enabled: boolean,
    private readonly probe: Probe = hostProbe(),
    private readonly now: () => number = Date.now,
  ) {}

  async get(cli: string, refresh = false): Promise<AgentModels> {
    const lister = LISTERS[cli];
    const binary = MODEL_GUIDANCE.find((tool) => tool.cli === cli)?.binary;
    if (!this.enabled || !lister || !binary) return this.serve(cli, undefined);
    const entry = this.entries.get(cli);
    const age = entry ? this.now() - entry.at : Infinity;
    const fresh = entry && age < (entry.ok ? MODEL_LIST_TTL_MS : FAILED_LIST_TTL_MS);
    if (entry && fresh && !(refresh && age >= REFRESH_MIN_MS)) return this.serve(cli, entry);
    let inFlight = this.pending.get(cli);
    if (!inFlight) {
      inFlight = this.ask(cli, binary, lister).finally(() => this.pending.delete(cli));
      this.pending.set(cli, inFlight);
    }
    return this.serve(cli, await inFlight);
  }

  /**
   * The answer, merged into the catalog as it is now, so a models.dev
   * refresh reaches the providers the CLI did not name without waiting
   * out the CLI's day.
   */
  private serve(cli: string, entry: Entry | undefined): AgentModels {
    if (!entry?.listed || entry.listedAt === undefined) return { cli, source: "catalog", providers: providersForCli(cli) };
    return { cli, source: "cli", refreshedAt: new Date(entry.listedAt).toISOString(), providers: mergeListed(cli, entry.listed) };
  }

  private async ask(cli: string, binary: string, lister: Lister): Promise<Entry> {
    const at = this.now();
    const previous = this.entries.get(cli);
    let entry: Entry;
    try {
      const lines = await this.probe(binary, lister.args, lister.input, lister.done);
      const listed = lister.parse(lines);
      if (listed.length === 0) throw new Error(`${binary} listed no models`);
      entry = { at, ok: true, listed, listedAt: at };
    } catch {
      // Not installed, not answering, or an answer this version does not
      // shape the way the parser expects. A list it gave before still
      // stands, and the catalog stands in when there is none; either way
      // it is asked again sooner than a day.
      entry = { at, ok: false, ...(previous?.listed ? { listed: previous.listed, listedAt: previous.listedAt } : {}) };
    }
    this.entries.set(cli, entry);
    return entry;
  }
}
