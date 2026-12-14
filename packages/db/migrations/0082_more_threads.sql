ALTER TABLE project_coordinators ALTER COLUMN max_threads SET DEFAULT 10;
-- 3 was the old default, which no released console could have chosen.
UPDATE project_coordinators SET max_threads = 10 WHERE max_threads = 3;
