-- Files sent with a session's first message wait in the artifact store until
-- the run has a workspace; the run names them here until they are placed.
ALTER TABLE agent_runs ADD COLUMN input_files jsonb;
