/**
 * Ollama as a model provider: Ollama Cloud, or a server at OLLAMA_BASE_URL.
 * An agent opts in by its model string, `ollama/<model>`. The prefix is
 * Bento's, and adapters strip it before the CLI sees the id.
 */

/** Where a run goes when no OLLAMA_BASE_URL is saved. */
export const OLLAMA_CLOUD_URL = "https://ollama.com";

/** The only credentials an Ollama run is given, whichever tool runs it. */
export const OLLAMA_CREDENTIAL_NAMES = ["OLLAMA_API_KEY", "OLLAMA_BASE_URL"] as const;

const PREFIX = "ollama/";

export function isOllamaModel(model: string): boolean {
  return model.startsWith(PREFIX) && model.length > PREFIX.length;
}

/** The id Ollama knows the model by: "gpt-oss:120b" for "ollama/gpt-oss:120b". */
export function ollamaModelId(model: string): string {
  return isOllamaModel(model) ? model.slice(PREFIX.length) : model;
}

/**
 * The address without a trailing slash or /v1: each harness appends its own
 * path. A saved /v1 is accepted, not doubled.
 */
export function ollamaServerUrl(saved: string | undefined): string {
  const trimmed = (saved ?? "").trim().replace(/\/+$/, "").replace(/\/v1$/, "");
  return trimmed || OLLAMA_CLOUD_URL;
}

export function hasOllamaCredentials(env: Readonly<Record<string, string>>): boolean {
  return Boolean(env.OLLAMA_API_KEY || env.OLLAMA_BASE_URL);
}

export function ollamaCredentialsOnly(env: Readonly<Record<string, string>>): Record<string, string> {
  const only: Record<string, string> = {};
  for (const name of OLLAMA_CREDENTIAL_NAMES) {
    const value = env[name];
    if (value) only[name] = value;
  }
  return only;
}

/** Ollama Cloud needs a key. A server the organization named may not. */
export function missingOllamaCredentials(env: Readonly<Record<string, string>>): string[] {
  return ollamaServerUrl(env.OLLAMA_BASE_URL) === OLLAMA_CLOUD_URL && !env.OLLAMA_API_KEY ? ["OLLAMA_API_KEY"] : [];
}

/**
 * A Docker sandbox reaches this machine's loopback as host.docker.internal.
 * Other drivers dial the saved address.
 */
export function ollamaUrlFromSandbox(saved: string, driver: string): string {
  if (driver !== "docker") return saved;
  return saved.replace(/\/\/(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/, "//host.docker.internal");
}
