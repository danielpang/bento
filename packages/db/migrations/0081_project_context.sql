-- What a project's coordinator and threads work toward and read: a goal,
-- links, and uploaded files. project_files is a tenant table, so it carries
-- RLS, the org policy and the inherit trigger itself.
ALTER TABLE project_coordinators ADD COLUMN goal text;
ALTER TABLE project_coordinators ADD COLUMN links jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE TABLE project_files (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 organization_id text REFERENCES identity.organization(id) ON DELETE CASCADE,
 name text NOT NULL,
 mime text NOT NULL DEFAULT 'application/octet-stream',
 size_bytes integer NOT NULL,
 storage_key text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX project_files_name_idx ON project_files(project_id, name);
ALTER TABLE project_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE project_files FORCE ROW LEVEL SECURITY;
CREATE POLICY project_files_org_isolation ON project_files
 USING (organization_id IS NOT DISTINCT FROM bento_current_org())
 WITH CHECK (organization_id IS NOT DISTINCT FROM bento_current_org());
CREATE TRIGGER project_files_inherit_org BEFORE INSERT OR UPDATE ON project_files
 FOR EACH ROW EXECUTE FUNCTION bento_inherit_org('projects', 'project_id');
GRANT SELECT, INSERT, UPDATE, DELETE ON project_files TO bento_user;
