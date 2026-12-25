-- Skills an agent suggested in a conversation. Nothing is written to the
-- person's skill folders until they save one.
CREATE TABLE skill_proposals (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 feature_id uuid NOT NULL REFERENCES features(id) ON DELETE CASCADE,
 organization_id text REFERENCES identity.organization(id) ON DELETE CASCADE,
 name text NOT NULL,
 description text NOT NULL,
 instructions text NOT NULL,
 base_version text,
 status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','saved','dismissed')),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX skill_proposals_pending_idx ON skill_proposals(feature_id, name) WHERE status = 'pending';
ALTER TABLE skill_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE skill_proposals FORCE ROW LEVEL SECURITY;
CREATE POLICY skill_proposals_org_isolation ON skill_proposals
 USING (organization_id IS NOT DISTINCT FROM bento_current_org())
 WITH CHECK (organization_id IS NOT DISTINCT FROM bento_current_org());
CREATE TRIGGER skill_proposals_inherit_org BEFORE INSERT OR UPDATE ON skill_proposals
 FOR EACH ROW EXECUTE FUNCTION bento_inherit_org('features', 'feature_id');
GRANT SELECT, INSERT, UPDATE, DELETE ON skill_proposals TO bento_user;
