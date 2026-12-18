-- Moving a workstream (a project chat and its threads) to another machine.
-- moved_to names where it went and makes this row a pointer; handoff_id is
-- the move it last took part in, leaving or arriving; arrived_at is when it
-- arrived, so a copy nobody has used yet can be set aside again.
-- project_sessions is a tenant table already, so its policy and trigger
-- cover the new columns.
ALTER TABLE project_sessions ADD COLUMN moved_to text;
ALTER TABLE project_sessions ADD COLUMN moved_at timestamptz;
ALTER TABLE project_sessions ADD COLUMN handoff_id uuid;
ALTER TABLE project_sessions ADD COLUMN arrived_at timestamptz;
