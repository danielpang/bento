import type { AgentEvent, RunOutcome } from "@bento/core";
import { isOllamaModel, ollamaModelId, ollamaServerUrl } from "@bento/core";
import type { AgentAdapter, BuildCommandInput, McpFile } from "./adapter.js";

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

export const dshAdapter: AgentAdapter = {
  cli: "dsh",
  stdoutMode: "text",
  requiredEnv: ["DEEPSEEK_API_KEY"],
  optionalEnv: ["DEEPSEEK_BASE_URL"],
  /**
   * DEEPSEEK_BASE_URL (plus /chat/completions) and DEEPSEEK_API_KEY as a
   * bearer are the whole wiring.
   */
  modelProxy: { keys: ["DEEPSEEK_API_KEY"] },

  /**
   * DSH_HOME stays unset: the shim copies a fresh profile per invocation so
   * plugin state cannot leak between runs. An ollama/ model points the
   * DeepSeek provider at Ollama's /v1.
   */
  env(input: BuildCommandInput): Record<string, string> {
    return {
      DSH_MODEL: input.customProvider?.modelId ?? ollamaModelId(input.model),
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
    return isOllamaModel(input.model) ? [OLLAMA_PATCH] : [];
  },

  buildCommand(input: BuildCommandInput): string[] {
    const patch = input.customProvider
      ? ["--patch", CUSTOM_PATCH_PATH]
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
