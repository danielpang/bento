-- A session a person archived: hidden from Sessions until restored.
ALTER TABLE features ADD COLUMN archived_at timestamp with time zone;
