/** Public surface for embedding the server in another process. */
export { startServer, type StartOptions, type RunningServer } from "./server.js";
export { ensureLocalPostgres, type LocalPostgres } from "./local-postgres.js";
export { ensureEmbeddedPostgres, type EmbeddedPostgres, type EmbeddedPostgresOptions } from "./embedded-postgres.js";
export { cannotRenewClaudeLogin, claudeLogins } from "./orchestrator/claude-login.js";
export { localAgentAuthEnv, localAgentAuthMounts } from "./orchestrator/agent-auth.js";
export { sameRepositoryLocation, duplicateRepositoryLocation } from "./repository-identity.js";
