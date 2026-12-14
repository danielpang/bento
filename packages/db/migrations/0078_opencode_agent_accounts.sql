-- OpenCode Console device logins join the personal subscription connections.
ALTER TABLE agent_accounts DROP CONSTRAINT IF EXISTS agent_accounts_provider_check;
ALTER TABLE agent_accounts ADD CONSTRAINT agent_accounts_provider_check CHECK (provider IN ('anthropic', 'openai-codex', 'opencode'));
ALTER TABLE agent_account_logins DROP CONSTRAINT IF EXISTS agent_account_logins_provider_check;
ALTER TABLE agent_account_logins ADD CONSTRAINT agent_account_logins_provider_check CHECK (provider IN ('anthropic', 'openai-codex', 'opencode'));
