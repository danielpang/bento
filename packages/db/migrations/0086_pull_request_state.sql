-- What GitHub last said about a recorded pull request, so a project's list reads without a round trip per row.
ALTER TABLE feature_pull_requests ADD COLUMN state text NOT NULL DEFAULT 'open';
ALTER TABLE feature_pull_requests ADD COLUMN checks text;
ALTER TABLE feature_pull_requests ADD COLUMN mergeable text;
ALTER TABLE feature_pull_requests ADD COLUMN title text;
ALTER TABLE feature_pull_requests ADD COLUMN state_checked_at timestamptz;
