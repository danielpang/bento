import { isOllamaModel } from "./ollama.js";

/**
 * Credentials an organization stores for its agents. The server never
 * supplies any, so the operator's keys never enter a tenant's sandbox. For
 * Claude Code, an OpenRouter key is saved as ANTHROPIC_API_KEY with
 * ANTHROPIC_BASE_URL at https://openrouter.ai/api/v1.
 */
export interface AgentCredential {
  name: string;
  label: string;
  help: string;
  /** Secret values are masked; base URLs are not sensitive. */
  secret: boolean;
}

export const AGENT_CREDENTIALS: readonly AgentCredential[] = [
  {
    name: "ANTHROPIC_API_KEY",
    label: "Anthropic (Claude Code)",
    help: "Used by Claude Code, and by opencode or pi when running Claude models.",
    secret: true,
  },
  {
    name: "CLAUDE_CODE_OAUTH_TOKEN",
    label: "Claude subscription token",
    help: "Lets Claude Code run on a Claude subscription instead of an API key. Mint one in a terminal with: claude setup-token. Saved here it survives server restarts and replaces any token from the environment. The console offers this in local mode only: credentials are stored one value per organization, so on a hosted deployment it would put one member's personal subscription behind every other member's runs.",
    secret: true,
  },
  {
    name: "OPENAI_API_KEY",
    label: "OpenAI (Codex)",
    help: "Used by the Codex CLI, and by opencode or pi when running OpenAI models.",
    secret: true,
  },
  {
    name: "OPENROUTER_API_KEY",
    label: "OpenRouter",
    help: "Used by opencode, pi, and Codex. Claude Code does not read it: to send Claude Code through OpenRouter, save the OpenRouter key as the Anthropic key and set ANTHROPIC_BASE_URL to https://openrouter.ai/api/v1.",
    secret: true,
  },
  {
    name: "GEMINI_API_KEY",
    label: "Google Gemini",
    help: "Used by opencode and pi when running Gemini models, and by the Antigravity CLI, which signs in with a Google account everywhere else and can only run headlessly against this key.",
    secret: true,
  },
  {
    name: "CURSOR_API_KEY",
    label: "Cursor",
    help: "Used by the Cursor CLI, whichever model it runs. Composer, Grok, Claude and GPT are all billed through your Cursor plan, so none of them needs that company's own key.",
    secret: true,
  },
  {
    name: "POOLSIDE_API_KEY",
    label: "Poolside",
    help: "Used by the Poolside CLI, whichever Laguna model it runs. Create one in Poolside Platform under API keys: it is the same key pool login asks you to paste, so a key you already use in a terminal works here.",
    secret: true,
  },
  {
    name: "DEEPSEEK_API_KEY",
    label: "DeepSeek",
    help: "Used by DeepSeek Harness, opencode, and pi when running DeepSeek models against DeepSeek's own API. Create one in the DeepSeek platform console.",
    secret: true,
  },
  {
    name: "OPENCODE_API_KEY",
    label: "OpenCode Go",
    help: "Used by opencode when a model starts with opencode-go/, so runs spend your OpenCode Go plan. Create a personal API key in the OpenCode Console, in the workspace that has Go. Go covers only the person who subscribes, so keep it personal rather than sharing it with your team. You can also connect your OpenCode account under Personal subscriptions instead of saving a key.",
    secret: true,
  },
  {
    name: "META_API_KEY",
    label: "Meta (Muse Code)",
    help: "Used by Muse Code, whichever Muse Spark model it runs. Create one in the Meta AI developer console. Muse Code signs in with a browser everywhere else and can only run headlessly against this key.",
    secret: true,
  },
  {
    name: "AI_GATEWAY_API_KEY",
    label: "Vercel AI Gateway",
    help: "Used by fx, and by opencode, pi, and Codex when a model is prefixed with vercel/. Create one in the Vercel AI Gateway dashboard. Gateway bills every model through this key, so those runs need no Anthropic or OpenAI key of their own. To use a vendor key instead, pick pi or opencode without the vercel/ prefix.",
    secret: true,
  },
  {
    name: "OLLAMA_API_KEY",
    label: "Ollama",
    help: "Used by Claude Code, opencode, and DeepSeek Harness when an agent's model starts with ollama/. Create one in your ollama.com account to run on Ollama Cloud. A server of your own, set as the Ollama base URL, may not need one.",
    secret: true,
  },
  {
    name: "GITHUB_TOKEN",
    label: "GitHub token (pull requests)",
    help: "Lets stages with Create a pull request enabled push the feature branch and open the pull request, without installing the GitHub App. Use a fine grained personal access token with contents and pull request write access. It stays on the server and is never given to an agent.",
    secret: true,
  },
  {
    name: "ANTHROPIC_BASE_URL",
    label: "Anthropic base URL",
    help: "Point Claude Code somewhere else, for example https://openrouter.ai/api/v1 to bill through OpenRouter.",
    secret: false,
  },
  {
    name: "OPENAI_BASE_URL",
    label: "OpenAI base URL",
    help: "Point Codex at an OpenAI compatible gateway. OpenRouter and Vercel AI Gateway do not need this: pick that provider's model and save its key.",
    secret: false,
  },
  {
    name: "DEEPSEEK_BASE_URL",
    label: "DeepSeek base URL",
    help: "Point DeepSeek Harness at a compatible DeepSeek endpoint instead of the default API.",
    secret: false,
  },
  {
    name: "GOOGLE_GEMINI_BASE_URL",
    label: "Gemini base URL",
    help: "Point the Antigravity CLI at a Gemini compatible endpoint instead of the default API.",
    secret: false,
  },
  {
    name: "OLLAMA_BASE_URL",
    label: "Ollama base URL",
    help: "Where ollama/ models run. Leave it empty for Ollama Cloud (https://ollama.com), or enter the address of an Ollama server you run, for example http://gpu-box:11434. Bento does not run Ollama itself, so the agent's sandbox has to be able to reach this address.",
    secret: false,
  },
];

export const AGENT_CREDENTIAL_NAMES = AGENT_CREDENTIALS.map((c) => c.name);

/** How a tool names a model: bare id or provider/model. Guidance, not validated. */
export interface ModelGuidance {
  cli: string;
  label: string;
  /** Offered when a tool is picked, so setup can proceed on Enter. */
  defaultModel: string;
  format: string;
  /** Illustrative, not exhaustive. Confirm ids with your provider. */
  examples: readonly string[];
  /** Refuse provider-prefixed values for tools whose CLI cannot take them. */
  bareModelId?: boolean;
  /** The executable a sandbox needs for this tool. */
  binary: string;
  installUrl: string;
  installCommand: string;
}

export const MODEL_GUIDANCE: readonly ModelGuidance[] = [
  {
    cli: "claude-code",
    label: "Claude Code",
    defaultModel: "claude-sonnet-5",
    format: "A model id. Route through OpenRouter by also setting ANTHROPIC_BASE_URL, or prefix a model Ollama serves with ollama/.",
    examples: ["claude-sonnet-5", "claude-opus-5", "ollama/glm-5.1"],
    binary: "claude",
    installUrl: "https://docs.claude.com/en/docs/claude-code/setup",
    installCommand: "curl -fsSL https://claude.ai/install.sh | bash",
  },
  {
    cli: "codex",
    label: "Codex CLI",
    defaultModel: "gpt-5-codex",
    format:
      "A bare OpenAI id, an OpenRouter slug such as openai/gpt-5-mini, or vercel/ plus a Gateway slug. Selecting OpenRouter or Vercel AI Gateway uses that provider's key.",
    examples: ["gpt-5-codex", "openai/gpt-5-mini", "vercel/moonshotai/kimi-k3"],
    binary: "codex",
    installUrl: "https://github.com/openai/codex",
    installCommand: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
  },
  {
    cli: "cursor",
    label: "Cursor CLI",
    defaultModel: "claude-sonnet-5",
    format:
      "A model id supported by your Cursor plan. Cursor bills all of them, so Composer and Grok need no key of their own.",
    examples: ["claude-sonnet-5", "composer-2.5", "grok-4.6", "auto"],
    binary: "cursor-agent",
    installUrl: "https://cursor.com/cli",
    installCommand: "curl -fsS https://cursor.com/install | bash",
  },
  {
    cli: "opencode",
    label: "opencode",
    defaultModel: "anthropic/claude-sonnet-5",
    format:
      "provider/model. Prefix with openrouter/ to route through OpenRouter, or vercel/ to route through Vercel AI Gateway. Use openrouter/openrouter/auto to let OpenRouter pick per request. Prefix with opencode-go/ for a model on your OpenCode Go plan, or opencode/ for an OpenCode Zen free model, which needs no key. Prefix with ollama/ for a model Ollama serves.",
    examples: ["anthropic/claude-sonnet-5", "openrouter/z-ai/glm-4.6", "vercel/moonshotai/kimi-k3"],
    binary: "opencode",
    installUrl: "https://opencode.ai/docs/",
    installCommand: "curl -fsSL https://opencode.ai/install | bash",
  },
  {
    cli: "pi",
    label: "pi",
    defaultModel: "anthropic/claude-sonnet-5",
    format:
      "provider/model, optionally with :thinking. Prefix with openrouter/ for OpenRouter, or vercel/ for Vercel AI Gateway. Use openrouter/openrouter/auto to let OpenRouter pick per request. Prefix with opencode-go/ for a model on your OpenCode Go plan.",
    examples: ["anthropic/claude-sonnet-5", "openrouter/z-ai/glm-4.6", "vercel/moonshotai/kimi-k3"],
    binary: "pi",
    installUrl: "https://github.com/earendil-works/pi",
    installCommand: "npm install -g @earendil-works/pi-coding-agent",
  },
  {
    cli: "pool",
    label: "Poolside (pool)",
    defaultModel: "poolside/laguna-s-2.1",
    format:
      "A model id served by Poolside Platform, vendor prefix included. Route through OpenRouter instead by choosing pi or opencode as the tool.",
    examples: ["poolside/laguna-s-2.1"],
    binary: "pool",
    installUrl: "https://docs.poolside.ai/cli/install",
    installCommand: "curl -fsSL https://downloads.poolside.ai/pool/install.sh | sh",
  },
  {
    cli: "dsh",
    label: "DeepSeek Harness",
    defaultModel: "deepseek-v4-pro",
    format: "A bare DeepSeek model id, without a provider prefix, opencode-go/ followed by a model on your OpenCode Go plan, or ollama/ followed by a model Ollama serves.",
    examples: ["deepseek-v4-pro", "deepseek-v4-flash"],
    bareModelId: true,
    binary: "dsh",
    installUrl: "https://github.com/deepseek-ai/deepseek-harness/tree/master/packages/bundle/headless",
    installCommand: "npm install -g @deepseek-ai/dsh@0.1.1-rc.2",
  },
  {
    cli: "antigravity",
    label: "Antigravity CLI",
    defaultModel: "gemini-3.1-pro-high",
    format:
      "An Antigravity model slug, which names the model tier and its reasoning effort together. Only the Gemini ones are served to a Gemini API key.",
    examples: ["gemini-3.1-pro-high", "gemini-3.1-pro-low", "gemini-3.6-flash-high", "gemini-3.5-flash-medium"],
    bareModelId: true,
    binary: "agy",
    installUrl: "https://antigravity.google/docs/cli/overview",
    installCommand: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  },
  {
    cli: "muse",
    label: "Muse Code",
    defaultModel: "muse-spark-1.3",
    format: "A bare Muse Spark model id, without a provider prefix.",
    examples: ["muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.3-contributor"],
    bareModelId: true,
    binary: "muse",
    installUrl: "https://dev.meta.ai/docs/muse-code",
    installCommand: "curl -fsSL https://dev.meta.ai/install.sh | bash",
  },
  {
    cli: "fx",
    label: "fx",
    defaultModel: "moonshotai/kimi-k3",
    format:
      "A Vercel AI Gateway slug, vendor prefix included. Billed through AI_GATEWAY_API_KEY, not that vendor's own key. pi, opencode, and Codex can also pick Gateway: prefix the same slug with vercel/.",
    examples: ["moonshotai/kimi-k3", "openai/gpt-5.4"],
    binary: "fx",
    installUrl: "https://fx.sh/docs",
    installCommand: "curl -fsSL https://fx.sh/setup.sh | bash",
  },
  {
    cli: "fake",
    label: "Fake agent (for testing)",
    defaultModel: "fake-1",
    format: "Any value; the fake agent ignores it.",
    examples: ["fake-1"],
    binary: "sh",
    installUrl: "https://github.com/",
    installCommand: "true",
  },
];

/** Whether a tool reports cost. Bento records the CLI's figure, never its own. */
export function reportsCost(cli: string, model?: string): boolean {
  // Claude Code prices every model as a Claude model, so on an Ollama
  // model its figure is wrong, and Bento records none.
  if (cli === "claude-code" && model && isOllamaModel(model)) return false;
  return cli === "claude-code" || cli === "pi" || cli === "fake";
}

/** Tools that print a run's cost, from the catalog. The fake agent is left out. */
function toolNames(reporting: boolean): string[] {
  return MODEL_GUIDANCE.filter((tool) => tool.cli !== "fake" && reportsCost(tool.cli) === reporting).map(
    (tool) => tool.label,
  );
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The spend page's two lists, from the same catalog as the coverage sentence. */
export function spendReportingTools(): { reporting: string[]; silent: string[] } {
  return { reporting: toolNames(true), silent: toolNames(false) };
}

/** Accompanies any spend figure: most tools report nothing, so totals are floors. */
export function spendCoverageNote(): string {
  const { reporting, silent } = spendReportingTools();
  return `Only ${joinNames(reporting)} report what a run cost, and ${joinNames(silent)} report none. Claude Code runs on Ollama models report none either, because Claude Code would price them as Claude models. A run that fails before finishing reports nothing either, whichever tool it used. Any figure here is a floor rather than a full total.`;
}

export function modelGuidanceFor(cli: string): ModelGuidance | undefined {
  return MODEL_GUIDANCE.find((g) => g.cli === cli);
}

/** Saving any one of these lets an agent run: the first key of each provider tab in Settings, Agents. */
export const PROVIDER_API_KEYS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "OPENROUTER_API_KEY",
  "CURSOR_API_KEY",
  "GEMINI_API_KEY",
  "POOLSIDE_API_KEY",
  "DEEPSEEK_API_KEY",
  "META_API_KEY",
  "OPENCODE_API_KEY",
  "OLLAMA_API_KEY",
  "AI_GATEWAY_API_KEY",
];
