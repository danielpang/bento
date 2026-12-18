import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ensureRemoteToken,
  hasRemoteToken,
  isLoopbackBind,
  isPrivateAddress,
  readLocalKey,
  remoteConnectionString,
  rotateRemoteToken,
} from "@bento/server/remote-access";
import type { CliOptions } from "./cli-options.js";

const run = promisify(execFile);

export const SERVICE_NAME = "bento.service";

/** What another machine needs, printed only when the token is new. */
export function connectionLines(token: string, port: number, host = "127.0.0.1"): string[] {
  const user = os.userInfo().username;
  const machine = os.hostname();
  const lines = [
    `Access token (shown once, keep it somewhere safe): ${token}`,
    `Over SSH, add ${user}@${machine} in the Mac app's Settings, Machines, with remote port ${port} and this token.`,
  ];
  // Bound to loopback, only SSH reaches it, so a direct address would mislead.
  if (!isLoopbackBind(host)) {
    const address = host === "0.0.0.0" || host === "::" ? privateAddress() : host;
    if (address) lines.push(`On a private network: ${remoteConnectionString(address, port, token)}`);
    else lines.push(`On a private network, connect with bento://<this machine's private address>:${port}#<token>.`);
  }
  return lines;
}

/** The first address a client accepts unencrypted: a host name is read as public. */
function privateAddress(): string | null {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const entry of list ?? []) {
      if (!entry.internal && entry.family === "IPv4" && isPrivateAddress(entry.address)) return entry.address;
    }
  }
  return null;
}

export function tokenKeptLine(): string {
  return "Remote access is on with the existing token, which is never shown again. Run `bento remote token --rotate` for a new one.";
}

/** The command a service runs: this CLI, as it was invoked, serving remotely. */
export function serveCommand(options: Pick<CliOptions, "port" | "dataDir" | "sandbox" | "sandboxChosen" | "db">): string[] {
  const entry = process.argv[1] ? path.resolve(process.argv[1]) : "bento";
  return [
    process.execPath,
    ...process.execArgv,
    entry,
    "serve",
    "--remote",
    "--port",
    String(options.port),
    "--data-dir",
    options.dataDir,
    // Left out when nobody chose, so the service decides by whether Docker is there.
    ...(options.sandboxChosen === false ? [] : ["--sandbox", options.sandbox]),
    ...(options.db ? ["--db", options.db] : []),
  ];
}

function quoteSystemd(arg: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `"${arg.replace(/(["\\])/g, "\\$1")}"`;
}

/** A systemd user unit that keeps the server up across crashes and logins. */
export function systemdUnit(command: string[], env: NodeJS.ProcessEnv = process.env): string {
  return [
    "[Unit]",
    "Description=Bento server for remote machines",
    "After=network-online.target",
    "",
    "[Service]",
    `ExecStart=${command.map(quoteSystemd).join(" ")}`,
    // The agents' CLIs are found on the PATH this command was run with.
    `Environment=${quoteSystemd(`PATH=${env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`)}`,
    "Restart=on-failure",
    "RestartSec=5",
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

async function hasSystemd(): Promise<boolean> {
  if (process.platform !== "linux" || !existsSync("/run/systemd/system")) return false;
  try {
    await run("systemctl", ["--user", "show-environment"], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function runRemote(options: CliOptions): Promise<void> {
  const [action] = options.positionals;
  try {
    if (action === "token") return printToken(options);
    if (action === "status") return await printStatus(options);
    if (action === "setup") return await setup(options);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}

function printToken(options: CliOptions): void {
  if (options.rotate) {
    const token = rotateRemoteToken(options.dataDir);
    console.log("A new access token. The old one no longer works, so update every machine that used it.");
    for (const line of connectionLines(token, options.port)) console.log(line);
    return;
  }
  const created = ensureRemoteToken(options.dataDir);
  if (created) {
    for (const line of connectionLines(created, options.port)) console.log(line);
    return;
  }
  console.log("An access token exists. It is shown only when it is made: run `bento remote token --rotate` for a new one.");
}

async function setup(options: CliOptions): Promise<void> {
  const created = ensureRemoteToken(options.dataDir);
  const command = serveCommand(options);
  if (!(await hasSystemd())) {
    console.log("This system has no systemd user session, so start the server yourself and keep it running:");
    console.log(`  ${command.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(" ")}`);
  } else {
    const dir = path.join(os.homedir(), ".config", "systemd", "user");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, SERVICE_NAME), systemdUnit(command));
    await run("systemctl", ["--user", "daemon-reload"]);
    await run("systemctl", ["--user", "enable", "--now", SERVICE_NAME]);
    // A restart picks up a changed unit when the service was already running.
    await run("systemctl", ["--user", "restart", SERVICE_NAME]);
    console.log(`Bento is running as the systemd user service ${SERVICE_NAME}, on 127.0.0.1:${options.port}.`);
    console.log(`To keep it running after you log out: loginctl enable-linger ${os.userInfo().username}`);
  }
  if (created) for (const line of connectionLines(created, options.port)) console.log(line);
  else console.log(tokenKeptLine());
}

interface MachineInfo {
  version: string | null;
  hostname: string;
  platform: string;
  arch: string;
  sandboxDriver: string;
  remoteAccess: boolean;
  dataDirFreeBytes: number | null;
  migrations: { applied: number; known: number } | null;
  agents: { label: string; installed: boolean | null; signedIn: boolean }[];
}

async function printStatus(options: CliOptions): Promise<void> {
  const base = `http://127.0.0.1:${options.port}`;
  const key = readLocalKey(options.dataDir);
  let res: Response;
  try {
    res = await fetch(`${base}/api/machine`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error(`No Bento server answered on ${base}. Start one with \`bento serve --remote\` or \`bento remote setup\`.`);
  }
  if (res.status === 401) {
    throw new Error(`The server on ${base} refused this machine's key. Is it using another --data-dir than ${options.dataDir}?`);
  }
  if (!res.ok) throw new Error(`The server on ${base} answered ${res.status}.`);
  const info = (await res.json()) as MachineInfo;
  const free = info.dataDirFreeBytes === null ? "unknown" : `${(info.dataDirFreeBytes / 1024 ** 3).toFixed(1)} GB`;
  console.log(`${info.hostname}\t${info.platform}/${info.arch}\t${info.version ?? "unknown version"}`);
  console.log(`remote access\t${info.remoteAccess ? "on" : "off"}`);
  console.log(`sandboxes\t${info.sandboxDriver}`);
  console.log(`free disk\t${free}`);
  if (info.migrations) console.log(`migrations\t${info.migrations.applied} of ${info.migrations.known}`);
  console.log(`token\t${hasRemoteToken(options.dataDir) ? "set" : "none"}`);
  for (const agent of info.agents) {
    const installed = agent.installed === null ? "unknown" : agent.installed ? "installed" : "not installed";
    console.log(`${agent.label}\t${installed}\t${agent.signedIn ? "signed in" : "not signed in"}`);
  }
}
