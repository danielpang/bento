-- A project can hold several coordinator chats. The project's settings stay
-- on project_coordinators; each chat's own state moves to project_sessions,
-- and a thread names the chat that started it. project_sessions is a tenant
-- table, so it carries RLS, the org policy and the inherit trigger itself.
CREATE TABLE project_sessions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 organization_id text REFERENCES identity.organization(id) ON DELETE CASCADE,
 feature_id uuid NOT NULL REFERENCES features(id) ON DELETE CASCADE,
 coordinator_profile_id uuid REFERENCES agent_profiles(id) ON DELETE SET NULL,
 unattended_turns integer NOT NULL DEFAULT 0,
 session_since timestamptz,
 summary text,
 summary_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX project_sessions_feature_idx ON project_sessions(feature_id);
CREATE INDEX project_sessions_project_idx ON project_sessions(project_id);
ALTER TABLE project_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY project_sessions_org_isolation ON project_sessions
 USING (organization_id IS NOT DISTINCT FROM bento_current_org())
 WITH CHECK (organization_id IS NOT DISTINCT FROM bento_current_org());
CREATE TRIGGER project_sessions_inherit_org BEFORE INSERT OR UPDATE ON project_sessions
 FOR EACH ROW EXECUTE FUNCTION bento_inherit_org('projects', 'project_id');
GRANT SELECT, INSERT, UPDATE, DELETE ON project_sessions TO bento_user;

INSERT INTO project_sessions (project_id, organization_id, feature_id, coordinator_profile_id, unattended_turns, session_since, summary, summary_at, created_at)
SELECT c.project_id, c.organization_id, c.feature_id, c.coordinator_profile_id, c.unattended_turns, c.session_since, c.summary, c.summary_at, c.created_at
  FROM project_coordinators c
 WHERE c.feature_id IS NOT NULL;

ALTER TABLE features ADD COLUMN project_session_id uuid REFERENCES project_sessions(id) ON DELETE SET NULL;
UPDATE features f SET project_session_id = s.id
  FROM project_coordinators c JOIN project_sessions s ON s.feature_id = c.feature_id
 WHERE f.coordinator_id = c.id;

ALTER TABLE project_coordinators DROP COLUMN feature_id;
ALTER TABLE project_coordinators DROP COLUMN unattended_turns;
ALTER TABLE project_coordinators DROP COLUMN session_since;
ALTER TABLE project_coordinators DROP COLUMN summary;
ALTER TABLE project_coordinators DROP COLUMN summary_at;
