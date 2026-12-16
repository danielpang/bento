-- A project's threads run on one agent; the coordinator no longer picks among others.
ALTER TABLE project_coordinators DROP COLUMN thread_profile_ids;
