-- Notes the coordinator and the person keep for the project.
ALTER TABLE project_coordinators ADD COLUMN memory text;
-- What the coordinator's session wrote for the session that replaces it.
ALTER TABLE project_coordinators ADD COLUMN summary text;
ALTER TABLE project_coordinators ADD COLUMN summary_at timestamptz;
-- Agent profiles the coordinator may pick for a thread, besides the default.
ALTER TABLE project_coordinators ADD COLUMN thread_profile_ids jsonb NOT NULL DEFAULT '[]'::jsonb;
