-- When a person last changed the project's memory, so a running coordinator session hears it.
ALTER TABLE project_coordinators ADD COLUMN memory_edited_at timestamptz;
