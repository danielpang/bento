import { parseArgs } from "node:util";
import { parseRemoteConnection } from "@bento/server/remote-access";
import os from "node:os";
import path from "node:path";

/** client: server data and agents. runner: server data, local agents. local: all here. */
export type Mode = "client" | "runner" | "local";

export type Command = "board" | "serve" | "runner" | "login" | "update" | "uninstall" | "setup" | "repos" | "agents" | "pipeline" | "spend" | "sessions" | "mcp" | "swarm" | "remote";

/** The port `bento serve --remote` and `bento remote setup` use unless told otherwise. */
export const REMOTE_DEFAULT_PORT = 4400;

export interface CliOptions {
  command: Command;
  mode: Mode;
  server?: string;
  sandbox: "docker" | "local-process";
  /** False when --sandbox was left out, so `serve` may pick for a machine with no Docker. */
  sandboxChosen?: boolean;
  /** Database URL for local mode. Absent means bento manages one itself. */
  db?: string;
  dataDir: string;
  port: number;
  /** Local mode saves this choice; runner mode uses it for this process. */
  shareAgentAuth?: boolean;
  runnerId: string;
  project?: string;
  /** Bare words after a subcommand: the action, then its subject. */
  positionals: string[];
  tool?: string;
  skill?: string;
  /** For `repos add` and `repos set`. An empty string clears one. */
  setupCommand?: string;
  testCommand?: string;
  /** For `repos add` and `repos set`. Empty asks the checkout for its default. */
  baseBranch?: string;
  model?: string;
  agentName?: string;
  url?: string;
  mcpKey?: string;
  /** `serve --remote`: every API request needs the access token. */
  remote: boolean;
  /** Address `serve` binds. Loopback unless given. */
  host?: string;
  /** For `login`: a local server's access token, from --token or a bento:// string. */
  token?: string;
  /** For `remote token`. */
  rotate: boolean;
  quiet: boolean;
  help: boolean;
  version: boolean;
}

export const HELP = `bento - command centre for coordinating AI coding agents

Usage
  bento                                    Run everything on this machine
  bento --server <url>                     Use a server for both data and agents
  bento --server <url> --run-agents local  Use a server for data, run agents here

Interactive keys
  : or Ctrl+P commands   / find card   p projects   , setup
  Enter conversation    n new card    ? help       q quit

Commands
  update               Install the latest stable CLI release in place.
                       Restart the TUI afterward. Source checkouts use Git.
  uninstall            Remove this CLI installation after confirming with Y.
                       Keep your projects, settings, and credentials.
  setup                Connect repositories, add coding agents, assign them to
                       stages, and save provider keys. Everything a board needs
                       before agents can work, in one screen you can reopen.
  serve                Run the stack with no terminal UI and print its URL.
                       Used by the desktop app, or to keep a local server up.
  runner --server <url>
                       Execute agent runs this server holds for this machine,
                       with no terminal UI.
  serve --remote [--port <number>] [--host <address>]
                       Serve this machine to another one. Every request needs
                       an access token, made and printed the first time.
                       Binds 127.0.0.1 unless --host says otherwise, so reach
                       it over SSH.
  remote setup [--port <number>]
                       Make the access token and keep \`bento serve --remote\`
                       running as a systemd user service. Prints what to
                       enter on the other machine.
  remote token [--rotate]
                       Whether a token exists. --rotate makes a new one and
                       prints it; the old one stops working at once.
  remote status [--port <number>]
                       Ask the server on this machine what it reports to
                       other machines: version, agents, and free disk.
  login --server <url>
                       Sign this machine in. Used by the desktop app; the login
                       is shared with the other commands.
  login --server <url> --token <token>
  login --server bento://host:port#<token>
                       Save another machine's access token, for a server
                       started with \`bento serve --remote\`.
  repos [list]         Repositories the project spans, one per line.
  repos add <path> [--setup <cmd>] [--test <cmd>] [--base-branch <branch>]
                       Add a checkout. A card's workspace then holds a
                       worktree of each, side by side, so a change across
                       two of them is still one card.
  repos set <name> [--setup <cmd>] [--test <cmd>] [--base-branch <branch>]
                       Change what a repository installs, how its work is
                       checked, or the branch cards start from. Pass an
                       empty string to clear a command, or to detect the
                       base branch from the checkout again.
  repos remove <name>  Remove one. A project keeps at least one.
  agents [list]        Coding agents, one per line: name, tool, model, skill.
  agents add <name> --tool <cli> --model <model> [--skill <text>]
                       Pair a tool with a model.
  agents edit <name> [--name <new>] [--tool <cli>] [--model <model>] [--skill <text>]
                       Change one in place. Every stage using it follows,
                       which deleting and re-adding would not do.
  agents remove <name> Remove one.
  agents export [file] Write every named agent as YAML: the tool, the
                       model, and the skill. Prints to stdout with no file.
  agents import <file> Apply one. Agents are matched by name, so importing
                       twice edits rather than duplicating.
  pipeline export [file]
                       Write the whole pipeline as YAML: its stages, their
                       requirements, the agents that run them, and each
                       repository's commands. Prints to stdout with no file.
  pipeline import <file>
                       Apply one. Stages are matched by slug and updated in
                       place, so a live board keeps its cards where they are.
  spend                Agent spend for the project, one line per card.
  sessions             Conversations in the project, newest activity first.
  mcp [list]           MCP servers agents can call, one per line.
  mcp add <name> --url <url> [--key <value>]
                       Add a custom server. Pass --key for API key auth.
                       OAuth servers are connected in the web console.
  mcp remove <name>    Remove one.

Options
  --server <url>       Server holding your organization, projects, and history.
                       Without it, bento runs its own server on this machine.
  --run-agents <host>  Which machine runs agents: local or server.
                       Defaults to local without --server, server with it.
  --sandbox <driver>   How local agents are isolated: docker (default) or
                       local-process. local-process gives agents no isolation.
                       bento serve picks local-process by itself on a machine
                       with no Docker, and says so.
  --db <url>           Postgres for local data. Without this, bento manages its
                       own Postgres: a container, or for bento serve on a
                       machine with no Docker, one it runs from the data folder.
  --data-dir <path>    Where worktrees and state live (default ~/.bento)
  --port <number>      Port for the local server (default: any free port, or
                       ${REMOTE_DEFAULT_PORT} with --remote)
  --host <address>     Address serve --remote binds (default 127.0.0.1)
  --token <token>      A remote server's access token, for login
  --share-agent-auth   Let agents use the Claude, Codex, Cursor, opencode,
                       pi or Muse Code login already on this machine, instead
                       of an API key. Local mode saves this choice; Settings can
                       change it afterward. Only for agents running locally.
                       These are long lived credentials for a paid account, and an
                       agent can read anything its sandbox can, so only use
                       this on repositories you trust.
  --runner-id <name>   Name this machine reports when claiming work
                       (default: this computer's hostname)
  --project <name>     Initial board or setup project, or the project a
                       command acts on. Accepts a name or id.
  --setup <cmd>        Shell run once in a fresh sandbox, before any agent
                       starts. Sandboxes carry git and the coding agents
                       and no language runtime, so this is where a
                       repository installs the toolchain it needs.
  --test <cmd>         Shell the agent is told to run to check its work.
  --base-branch <branch>
                       Branch cards start from and open pull requests
                       against. Without it, bento uses the repository's
                       default (origin/HEAD, then main or master).
  --skill <text>       The agent's operating instructions, sent with every
                       run. Define what its stage write-up must contain.
  --tool <cli>         Coding tool for an agent: claude-code, codex, cursor,
                       opencode, pi, pool, dsh, antigravity, muse, fx.
  --model <model>      Model for an agent.
  --name <name>        New name, when editing an agent.
  --url <url>          MCP server URL, for mcp add.
  --key <value>        MCP API key, for mcp add.
  --quiet              Drop the startup progress lines from repos and agents
                       commands, for scripts that only want the output.
  -h, --help           Show this message
  -V, --version        Print the version

Environment
  BENTO_URL              Same as --server

Examples
  bento
      Everything here: your own database, board, and agents in containers.

  bento --server https://bento.example.com
      Thin client. Your team's board, and agents run on the server.

  bento --server https://bento.example.com --run-agents local
      Shared board, but agents run in containers on this machine against
      your local checkouts. Your code and agent keys stay here.

  bento remote setup
      On a VM: keep a server running for your Mac to connect to, over SSH.
      The Mac app's Settings, Machines takes user@host and the token.

  bento login --server bento://10.0.0.5:4400#bnt_...
      Use a machine on your private network, or over Tailscale.

  bento repos add ../api --project Checkout
      Make the project span a second repository. Cards then get a
      worktree of each.

  bento pipeline export team-pipeline.yaml
      Keep the pipeline beside the code it describes, and import it into
      the next project rather than clicking it together again.

  bento agents export team-agents.yaml
      Keep the named agents beside the code they work in, and import them
      into the next install rather than pairing them again.
`;

export function parseCliOptions(argv: string[]): CliOptions {
  // A leading bare word is the subcommand; everything else is flags.
  let command: Command = "board";
  let args = argv;
  const first = argv[0];
  if (first && !first.startsWith("-")) {
    if (
      first !== "serve" &&
      first !== "runner" &&
      first !== "login" &&
      first !== "update" &&
      first !== "uninstall" &&
      first !== "setup" &&
      first !== "repos" &&
      first !== "pipeline" &&
      first !== "agents" &&
      first !== "spend" &&
      first !== "sessions" &&
      first !== "mcp" &&
      first !== "swarm" &&
      first !== "remote"
    ) {
      throw new Error(
        `unknown command "${first}". Use setup, serve, runner, login, update, uninstall, repos, pipeline, agents, spend, sessions, mcp, or remote, or no command for the board.`,
      );
    }
    command = first;
    // Not offered in the terminal yet. The rest is ignored so cli.tsx can say
    // so rather than fail on a flag.
    args = first === "swarm" ? [] : argv.slice(1);
  }

  // `repos` and `agents` take bare words, consumed before flag parsing so a
  // path or name starting with "-" is not read as a flag.
  const positionals: string[] = [];
  if (
    command === "repos" ||
    command === "agents" ||
    command === "pipeline" ||
    command === "mcp" ||
    command === "remote"
  ) {
    while (args[0] && !args[0].startsWith("-")) {
      positionals.push(args[0]);
      args = args.slice(1);
    }
  }

  const { values } = parseArgs({
    args,
    options: {
      server: { type: "string" },
      "run-agents": { type: "string" },
      // The old spelling, kept working but undocumented: it decides where
      // runs execute.
      agents: { type: "string" },
      sandbox: { type: "string" },
      db: { type: "string" },
      "data-dir": { type: "string" },
      port: { type: "string" },
      "runner-id": { type: "string" },
      project: { type: "string" },
      tool: { type: "string" },
      model: { type: "string" },
      name: { type: "string" },
      "share-agent-auth": { type: "boolean" },
      quiet: { type: "boolean" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
      skill: { type: "string" },
      setup: { type: "string" },
      test: { type: "string" },
      "base-branch": { type: "string" },
      url: { type: "string" },
      key: { type: "string" },
      remote: { type: "boolean" },
      host: { type: "string" },
      token: { type: "string" },
      rotate: { type: "boolean" },
    },
    allowPositionals: false,
  });

  const sandbox = values.sandbox ?? "docker";
  if (sandbox !== "docker" && sandbox !== "local-process") {
    throw new Error(`--sandbox must be "docker" or "local-process", not "${sandbox}"`);
  }

  let server = values.server ?? process.env.BENTO_URL;
  let token = values.token;
  // A connection string names the address and carries the token after #.
  if (server?.startsWith("bento://")) {
    const parsed = parseRemoteConnection(server);
    server = parsed.url;
    token ??= parsed.token ?? undefined;
  }
  if (values.remote && command !== "serve") throw new Error("--remote applies to bento serve");
  if (values.host !== undefined && !(command === "serve" && values.remote)) {
    throw new Error("--host applies to bento serve --remote: without a token a server stays on 127.0.0.1");
  }
  if (values.token !== undefined && command !== "login") throw new Error("--token applies to bento login");
  if (values.rotate && !(command === "remote" && positionals[0] === "token")) {
    throw new Error("--rotate applies to bento remote token");
  }
  if (command === "remote" && !["setup", "token", "status"].includes(positionals[0] ?? "")) {
    throw new Error("remote needs an action: bento remote setup, bento remote token, or bento remote status");
  }
  const agents = values["run-agents"] ?? values.agents ?? (server ? "server" : "local");
  if (agents !== "local" && agents !== "server") {
    throw new Error(`--run-agents must be "local" or "server", not "${agents}"`);
  }
  if (!server && agents === "server") {
    throw new Error("--run-agents server needs --server <url>: there is no server to run them on otherwise");
  }
  if (command === "runner" && !server) {
    throw new Error("runner needs --server <url>: it executes work that a server is holding");
  }
  if (command === "login" && !server) {
    throw new Error("login needs --server <url>: there is nothing to sign in to otherwise");
  }

  const port = values.port ? Number(values.port) : values.remote || command === "remote" ? REMOTE_DEFAULT_PORT : 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`--port must be a port number, not "${values.port}"`);
  }

  const mode: Mode = !server ? "local" : agents === "local" ? "runner" : "client";

  return {
    command,
    mode: command === "runner" ? "runner" : mode,
    ...(server ? { server } : {}),
    sandbox,
    sandboxChosen: values.sandbox !== undefined,
    ...(values.db ? { db: values.db } : {}),
    dataDir: values["data-dir"] ?? path.join(os.homedir(), ".bento"),
    port,
    ...(values["share-agent-auth"] !== undefined ? { shareAgentAuth: values["share-agent-auth"] } : {}),
    runnerId: values["runner-id"] ?? os.hostname(),
    ...(values.project ? { project: values.project } : {}),
    ...(values.tool ? { tool: values.tool } : {}),
    ...(values.model ? { model: values.model } : {}),
    ...(values.skill !== undefined ? { skill: values.skill } : {}),
    ...(values.setup !== undefined ? { setupCommand: values.setup } : {}),
    ...(values.test !== undefined ? { testCommand: values.test } : {}),
    ...(values["base-branch"] !== undefined ? { baseBranch: values["base-branch"].trim() } : {}),
    ...(values.name ? { agentName: values.name } : {}),
    ...(values.url ? { url: values.url } : {}),
    ...(values.key ? { mcpKey: values.key } : {}),
    remote: values.remote ?? false,
    ...(values.host ? { host: values.host } : {}),
    ...(token ? { token } : {}),
    rotate: values.rotate ?? false,
    positionals,
    quiet: values.quiet ?? false,
    help: values.help ?? false,
    version: values.version ?? false,
  };
}

export function describeMode(options: CliOptions, sandbox?: string): string {
  const driver = sandbox ?? options.sandbox;
  switch (options.mode) {
    case "local":
      return `local · agents in ${driver}`;
    case "runner":
      return `${options.server} · agents here in ${driver}`;
    case "client":
      return `${options.server} · agents on server`;
  }
}
