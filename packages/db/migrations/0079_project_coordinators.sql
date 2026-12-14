-- Projects mode: a coordinator chat per project that starts threads (session
-- cards) and hears how they end. project_coordinators is a tenant table, so it
-- carries RLS, the org policy and the inherit trigger itself.
CREATE TABLE project_coordinators (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 organization_id text REFERENCES identity.organization(id) ON DELETE CASCADE,
 feature_id uuid REFERENCES features(id) ON DELETE SET NULL,
 coordinator_profile_id uuid REFERENCES agent_profiles(id) ON DELETE SET NULL,
 thread_profile_id uuid REFERENCES agent_profiles(id) ON DELETE SET NULL,
 instructions text,
 max_threads integer NOT NULL DEFAULT 3,
 unattended_turns integer NOT NULL DEFAULT 0,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX project_coordinators_project_idx ON project_coordinators(project_id);
ALTER TABLE project_coordinators ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_coordinators FORCE ROW LEVEL SECURITY;
CREATE POLICY project_coordinators_org_isolation ON project_coordinators
 USING (organization_id IS NOT DISTINCT FROM bento_current_org())
 WITH CHECK (organization_id IS NOT DISTINCT FROM bento_current_org());
CREATE TRIGGER project_coordinators_inherit_org BEFORE INSERT OR UPDATE ON project_coordinators
 FOR EACH ROW EXECUTE FUNCTION bento_inherit_org('projects', 'project_id');
GRANT SELECT, INSERT, UPDATE, DELETE ON project_coordinators TO bento_user;

ALTER TABLE features ADD COLUMN kind text NOT NULL DEFAULT 'card' CHECK (kind IN ('card','coordinator'));
ALTER TABLE features ADD COLUMN coordinator_id uuid REFERENCES project_coordinators(id) ON DELETE SET NULL;
ALTER TABLE features ADD COLUMN coordinator_told jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE INDEX features_coordinator_idx ON features(coordinator_id) WHERE coordinator_id IS NOT NULL;

ALTER TABLE feature_messages ADD COLUMN source text NOT NULL DEFAULT 'person' CHECK (source IN ('person','thread'));
ALTER TABLE feature_messages ADD COLUMN source_feature_id uuid REFERENCES features(id) ON DELETE SET NULL;
