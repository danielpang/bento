import type { AgentEvent, RunOutcome } from "@bento/core";
import { isOllamaModel, ollamaModelId, ollamaServerUrl } from "@bento/core";
import { providerBaseUrl, type AgentAdapter, type BuildCommandInput, type McpFile } from "./adapter.js";

/**
 * dsh requests max_tokens 256000, which Ollama refuses above the model's
 * limit, and only plugin config can lower it. Under /tmp: writable on every
 * driver, no secret.
 */
const OLLAMA_PATCH: McpFile = {
  path: "/tmp/bento/dsh-ollama.patch.yml",
  content: "- id: llm-deepseek\n  config:\n    maxTokens: 32768\n",
};
const CUSTOM_PATCH_PATH = "/tmp/bento/dsh-custom.patch.yml";
const OPENCODE_GO_PATCH_PATH = "/tmp/bento/dsh-opencode-go.patch.yml";
const OPENCODE_GO_PREFIX = "opencode-go/";
/** Go serves every model on its OpenAI API; the proxy's address replaces it. */
const OPENCODE_GO_OPENAI = "https://opencode.ai/inference/go/openai/v1";

const isOpencodeGo = (model: string) => model.startsWith(OPENCODE_GO_PREFIX);

export const dshAdapter: AgentAdapter = {
  cli: "dsh",
  stdoutMode: "text",
  requiredEnv: ["DEEPSEEK_API_KEY"],
  requiredEnvFor: (model) => (isOpencodeGo(model) ? ["OPENCODE_API_KEY"] : ["DEEPSEEK_API_KEY"]),
  optionalEnv: ["DEEPSEEK_BASE_URL", "OPENCODE_API_KEY"],
  /**
   * DEEPSEEK_BASE_URL (plus /chat/completions) and DEEPSEEK_API_KEY as a
   * bearer are the whole wiring. OpenCode Go is a route of its own, below.
   */
  modelProxy: { keys: ["DEEPSEEK_API_KEY", "OPENCODE_API_KEY"] },

  /**
   * DSH_HOME stays unset: the shim copies a fresh profile per invocation so
   * plugin state cannot leak between runs. An ollama/ model points the
   * DeepSeek provider at Ollama's /v1.
   */
  env(input: BuildCommandInput): Record<string, string> {
    return {
      DSH_MODEL: input.customProvider?.modelId
        ?? (isOpencodeGo(input.model) ? input.model.slice(OPENCODE_GO_PREFIX.length) : ollamaModelId(input.model)),
      DSH_TOOLS_MODE: "native",
      DSH_PERMISSION_MODE: "danger-full-access",
      DSH_TELEMETRY_DISABLED: "1",
      ...(isOllamaModel(input.model)
        ? {
            DEEPSEEK_BASE_URL: `${ollamaServerUrl(input.credentials?.OLLAMA_BASE_URL)}/v1`,
            DEEPSEEK_API_KEY: input.credentials?.OLLAMA_API_KEY || "ollama",
          }
        : {}),
    };
  },

  files(input: BuildCommandInput): McpFile[] {
    if (input.customProvider) {
      const provider = input.customProvider;
      const quote = (value: string) => JSON.stringify(value);
      return [{
        path: CUSTOM_PATCH_PATH,
        content: [
          "- id: agent-default-model",
          "  config:",
          `    provider: ${quote(provider.slug)}`,
          `    model: ${quote(provider.modelId)}`,
          "- id: llm-pi-ai",
          "  config:",
          "    providers:",
          `      ${provider.slug}:`,
          `        displayName: ${quote(provider.name)}`,
          "        apiKeyEnv: BENTO_CUSTOM_PROVIDER_API_KEY",
          `        api: ${provider.protocol === "anthropic" ? "anthropic-messages"
            : provider.protocol === "openai-responses" ? "openai-responses" : "openai-completions"}`,
          `        baseURL: ${quote(provider.baseUrl)}`,
          "        models:",
          ...provider.models.flatMap((model) => [
            `          - id: ${quote(model.id)}`,
            `            name: ${quote(model.name)}`,
          ]),
          "",
        ].join("\n"),
      }];
    }
    if (isOpencodeGo(input.model)) return [opencodeGoPatch(input)];
    return isOllamaModel(input.model) ? [OLLAMA_PATCH] : [];
  },

  buildCommand(input: BuildCommandInput): string[] {
    const patch = input.customProvider
      ? ["--patch", CUSTOM_PATCH_PATH]
      : isOpencodeGo(input.model) ? ["--patch", OPENCODE_GO_PATCH_PATH]
      : isOllamaModel(input.model) ? ["--patch", OLLAMA_PATCH.path] : [];
    return ["dsh", "--profile", "headless", ...patch, ...(input.extraArgs ?? []), input.prompt];
  },

  parseEvent(_line: string): AgentEvent | null {
    return null;
  },

  extractOutcome(events: AgentEvent[], exitCode: number): RunOutcome {
    if (exitCode !== 0) return { ok: false, error: `dsh stopped before reporting a result (exit code ${exitCode})` };
    return events.some((event) => event.type === "message" && event.role === "assistant")
      ? { ok: true }
      : { ok: false, error: "dsh finished without readable output" };
  },
};

/**
 * dsh's pi-ai trails Go's model list and sends no x-opencode-session, which Go
 * asks every harness for, so the route is declared here with the run's model.
 */
function opencodeGoPatch(input: BuildCommandInput): McpFile {
  const model = JSON.stringify(input.model.slice(OPENCODE_GO_PREFIX.length));
  const baseUrl = JSON.stringify(providerBaseUrl(input.credentials, "OPENCODE_GO_BASE_URL", OPENCODE_GO_OPENAI));
  return {
    path: OPENCODE_GO_PATCH_PATH,
    content: [
      "- id: agent-default-model",
      "  config:",
      "    provider: opencode-go",
      `    model: ${model}`,
      "- id: llm-pi-ai",
      "  config:",
      "    providers:",
      "      opencode-go:",
      "        displayName: OpenCode Go",
      "        apiKeyEnv: OPENCODE_API_KEY",
      "        api: openai-completions",
      `        baseURL: ${baseUrl}`,
      "        headers:",
      `          x-opencode-session: ${JSON.stringify(`ses_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`)}`,
      "        models:",
      `          - id: ${model}`,
      `            name: ${model}`,
      "",
    ].join("\n"),
  };
}
