-- When the coordinator's current agent session began. Null: with its first run.
ALTER TABLE project_coordinators ADD COLUMN session_since timestamptz;
