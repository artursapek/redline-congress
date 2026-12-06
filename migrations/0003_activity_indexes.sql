-- Indexes for the activity-ordered bill lists (home feed fallback, sitemap).
-- The expression must match ACTIVITY_DATE_SQL in worker/db.ts exactly.
CREATE INDEX IF NOT EXISTS idx_bills_activity_date
  ON bills (MAX(COALESCE(latest_version_date, ''), COALESCE(latest_action_date, '')));
CREATE INDEX IF NOT EXISTS idx_bills_latest_action ON bills (latest_action_date);
