import type { AgentCli, AgentDelta, AgentEvent, CustomProviderProtocol, RunOutcome } from "@bento/core";
import { hasOllamaCredentials, OLLAMA_CREDENTIAL_NAMES, ollamaNeedsSavedCredentials, routesToOllama } from "@bento/core";
import type { BrowserAccess } from "./browser.js";

export interface BuildCommandInput {
  prompt: string;
  model: string;
  cwd: string;
  resumeSessionId?: string;
  extraArgs?: string[];
  /**
   * This run's credentials under Bento's stored names. Only base URLs may go
   * into argv, which a process listing shows; keys travel through env.
   */
  credentials?: Readonly<Record<string, string>>;
  customProvider?: CustomProviderSelection;
  /** A person can answer on this run, so a tool that can ask may. Off elsewhere. */
  askUser?: boolean;
  /** The browser this run may use. Off unless the person turned it on for the session. */
  browser?: BrowserAccess;
}

export interface CustomProviderSelection {
  slug: string;
  name: string;
  protocol: CustomProviderProtocol;
  baseUrl: string;
  modelId: string;
  models: { id: string; name: string }[];
}

/**
 * Maps one agent CLI onto the run lifecycle. Adapters never spawn: the
 * orchestrator runs the command and feeds stdout to parseEvent.
 */
/**
 * A live conversation over stdin. "steer" reaches the agent mid work; "queue"
 * waits for the turn. Declare exactly one of `encodeMessage` (a line per
 * message, nothing to answer) and `connect` (a protocol with state or
 * replies).
 */
export interface LiveSession {
  delivery: "steer" | "queue";
  /** Absent means always. The fake agent keys off the prompt. */
  appliesTo?(input: BuildCommandInput): boolean;
  /**
   * A run whose row has no `agent_runs.live_session` record ran one-shot, so
   * a reattach to it must not go live.
   */
  liveSinceRecord?: boolean;
  /** Can stop the turn and keep the session open (LiveProtocol.interrupt). */
  interrupts?: boolean;
  buildCommand(input: BuildCommandInput): string[];
  encodeMessage?(text: string, kind: "initial" | "followUp"): string;
  /**
   * `attach` is true for an already running process: no handshake, and the
   * session id comes from `input.resumeSessionId`.
   */
  connect?(input: BuildCommandInput, how: { attach: boolean }): LiveProtocol;
}

/** Every method returns the stdin lines to write; the executor writes them. */
export interface LiveProtocol {
  /** The handshake, then the prompt, which may be held until `read`. */
  open(prompt: string | null): string[];
  /**
   * Lines to write now, or held (counted in `held`) until `read`. Null when
   * this process will never take it: put it back for the next run.
   */
  send(text: string): string[] | null;
  /**
   * Sees every stdout line before parsing. `write` answers the process;
   * `events`, when present, replace parseEvent's.
   */
  read(line: string): {
    write: string[];
    events?: AgentEvent[];
    asks?: LiveAsk[];
    withdrawn?: string[];
  };
  readonly held: number;
  /**
   * Another turn is still due after this result (Claude Code runs messages
   * sent mid turn as one more). While true the process is neither held nor
   * closed.
   */
  readonly working?: boolean;
  /**
   * Stops the turn, not the process. Empty when the turn has not announced
   * itself yet (sent from `read`); null when no turn can be named.
   */
  interrupt?(): string[] | null;
  answer?(ask: LiveAsk, answers: Record<string, string>): string[];
  decline?(ask: LiveAsk, reason: string): string[];
  /** Replaces variables in the running process, which reads them on its next request. */
  setEnv?(variables: Record<string, string>): string[];
}

export interface AskQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

/**
 * `id` (the process's request id) and `input` are stored, so a reattached
 * process can answer.
 */
export interface LiveAsk {
  id: string;
  questions: AskQuestion[];
  input: unknown;
}

/** One assistant message read back from a CLI's own session record. */
export interface RecoveredMessage {
  text: string;
  /** In the live stream's shape, with the ids that prevent a second recovery. */
  raw: unknown;
}

/**
 * Reads the conversation back from the CLI's session storage to fill a
 * detached run's gap. Optional: needs a stable way to read it.
 */
export interface SessionRecovery {
  /** argv that prints the session's record. A non-zero exit means no record. */
  readLogCommand(sessionId: string, cwd: string): string[];
  parseLog(raw: string): RecoveredMessage[];
  /**
   * CLI-native ids of a persisted event, for telling delivered from missed
   * and dropping reattach replays. Assistant messages must carry one. Events
   * with none are never recovered against or dropped.
   */
  persistedIds(event: AgentEvent): string[];
}

/**
 * The gateway URL plus the run-scoped token. Adapters never see the upstream
 * URL or a real credential.
 */
export interface McpRemoteServer {
  slug: string;
  url: string;
  transport: "http" | "sse";
  headers: Record<string, string>;
}

export interface McpFile {
  path: string;
  content: string;
}

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function isSandboxHomePath(path: string): boolean {
  return path === "~" || path.startsWith("~/");
}

export function sandboxPathExpression(path: string): string {
  if (path === "~") return '"${HOME:-/root}"';
  if (path.startsWith("~/")) return `"\${HOME:-/root}"${shellQuote(path.slice(1))}`;
  return shellQuote(path);
}

export function resolveSandboxPath(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return `${home}${path.slice(1)}`;
  return path;
}

/**
 * renderConfig is also called with an empty list, so a stale config is
 * overwritten: sandboxes outlive runs.
 */
export interface McpCapability {
  renderConfig(servers: McpRemoteServer[]): McpFile[];
  extraArgs?(): string[];
  /** Only read on the first spawn: a resume attach inherits the environment. */
  env?(servers: McpRemoteServer[]): Record<string, string>;
}

export interface AgentAdapter {
  cli: AgentCli;
  /** Plain text is buffered into one message; absent means newline-delimited events. */
  stdoutMode?: "text";
  /** Credentials the agent cannot run without. */
  requiredEnv: string[];
  /** Forwarded when the organization has them. Includes base URL overrides. */
  optionalEnv?: string[];
  /**
   * Stand-ins for requiredEnv (a login token for an API key). Any one present
   * lets the agent start.
   */
  authAlternatives?: string[];
  /**
   * The tool's own login paths. Mounted only in local mode and only when
   * enabled: an agent can read anything its sandbox can.
   */
  configPaths?: string[];
  /** Per-model credentials for provider agnostic tools. Overrides requiredEnv. */
  requiredEnvFor?(model: string): string[];
  /**
   * Per-run env, merged under stored credentials (which win). Not an `env
   * VAR=x` argv prefix: argv[0] names the binary for spawn-failure detection.
   */
  env?(input: BuildCommandInput): Record<string, string>;
  /**
   * Files written before every run, since sandboxes outlive runs. Never
   * secrets: those travel through env.
   */
  files?(input: BuildCommandInput): McpFile[];
  mcp?: McpCapability;
  /**
   * Keys this tool reaches through the model proxy: the sandbox gets a run
   * token under the key's name and the proxy's address as the base URL. List
   * a key only once every call for it goes to that base URL; an unlisted key
   * reaches the sandbox.
   */
  modelProxy?: {
    keys: readonly string[];
    /**
     * The base URLs travel in a home file, which the local process driver
     * does not write, so its runs keep raw keys.
     */
    homeFile?: boolean;
  };
  live?: LiveSession;
  sessionRecovery?: SessionRecovery;
  buildCommand(input: BuildCommandInput): string[];
  parseEvent(line: string): AgentEvent | null;
  /**
   * Recognizes a streaming fragment before parseEvent, so it never reaches
   * the transcript or the stray output tail. Empty text is chatter: consumed,
   * not forwarded.
   */
  parseDelta?(line: string): Pick<AgentDelta, "channel" | "text"> | null;
  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome;
}

/** requiredEnvFor replaces requiredEnv (never or-ed), so an empty list stays empty. */
export function requiredEnvForModel(
  adapter: Pick<AgentAdapter, "requiredEnv" | "requiredEnvFor">,
  model?: string,
): string[] {
  if (model && adapter.requiredEnvFor) return adapter.requiredEnvFor(model);
  return adapter.requiredEnv;
}

export function forwardedEnvNames(
  adapter: Pick<AgentAdapter, "requiredEnv" | "optionalEnv" | "authAlternatives" | "requiredEnvFor">,
  model?: string,
): string[] {
  return [
    ...requiredEnvForModel(adapter, model),
    ...(adapter.optionalEnv ?? []),
    ...(adapter.authAlternatives ?? []),
  ];
}

export function lastResultEvent(events: AgentEvent[]): Extract<AgentEvent, { type: "result" }> | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.type === "result") return ev;
  }
  return undefined;
}

/** From the run's credentials when set, else the provider's own. No trailing slash. */
export function providerBaseUrl(
  credentials: Readonly<Record<string, string>> | undefined,
  name: string,
  fallback: string,
): string {
  const value = credentials?.[name]?.trim();
  return (value || fallback).replace(/\/+$/, "");
}

export function providerKeyFor(model: string): string[] {
  const byProvider: Record<string, string> = {
    openrouter: "OPENROUTER_API_KEY",
    vercel: "AI_GATEWAY_API_KEY",
    anthropic: "ANTHROPIC_API_KEY",
    openai: "OPENAI_API_KEY",
    google: "GEMINI_API_KEY",
    gemini: "GEMINI_API_KEY",
    deepseek: "DEEPSEEK_API_KEY",
    "opencode-go": "OPENCODE_API_KEY",
  };
  const key = byProvider[model.split("/")[0] ?? ""];
  return key ? [key] : [];
}

/**
 * Always to Bento's Ollama, only once Ollama credentials are saved
 * (opencode), or never.
 */
export type OllamaRoute = "always" | "when-saved" | "never";

/** opencode looks up both its own and Ollama's credentials: see runsOnOllama. */
export function credentialNamesFor(
  adapter: Pick<AgentAdapter, "requiredEnv" | "optionalEnv" | "authAlternatives" | "requiredEnvFor"> & { cli?: string },
  model?: string,
): { required: string[]; optional: string[]; alternatives: string[]; ollama: OllamaRoute } {
  const own = {
    required: requiredEnvForModel(adapter, model),
    optional: adapter.optionalEnv ?? [],
    alternatives: adapter.authAlternatives ?? [],
  };
  if (!model || !adapter.cli || !routesToOllama(adapter.cli, model)) return { ...own, ollama: "never" };
  if (ollamaNeedsSavedCredentials(adapter.cli)) {
    return { ...own, optional: [...own.optional, ...OLLAMA_CREDENTIAL_NAMES], ollama: "when-saved" };
  }
  return { required: [], optional: [...OLLAMA_CREDENTIAL_NAMES], alternatives: [], ollama: "always" };
}

/**
 * An Ollama run gets Ollama's credentials only: an Anthropic key would
 * otherwise go to whatever OLLAMA_BASE_URL names.
 */
export function runsOnOllama(names: { ollama: OllamaRoute }, found: Readonly<Record<string, string>>): boolean {
  return names.ollama === "always" || (names.ollama === "when-saved" && hasOllamaCredentials(found));
}

/** Content rides argv, not exec env, which the sprite driver puts in the exec URL. */
export function writeFileCommand(file: McpFile): string[] {
  const dir = sandboxPathExpression(file.path.replace(/\/[^/]+$/, "") || "/");
  const path = sandboxPathExpression(file.path);
  return ["sh", "-c", `if [ ! -d ${dir} ]; then mkdir -p ${dir} && chmod 700 ${dir}; fi && printf %s ${shellQuote(file.content)} > ${path} && chmod 600 ${path}`];
}
