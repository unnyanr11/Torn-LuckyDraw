BEGIN;

-- Remove the two redundant indexes identified by Supabase's performance advisor.
DROP INDEX IF EXISTS torn_lucky_draw.lucky_draw_host_disputes_status_created;
DROP INDEX IF EXISTS torn_lucky_draw.lucky_draw_host_dispute_activity_dispute_created;

-- Cover remaining foreign-key lookups used by account deletion checks and joins.
CREATE INDEX IF NOT EXISTS lucky_draw_host_dispute_activity_actor
  ON torn_lucky_draw.host_dispute_activity (actor_id);

CREATE INDEX IF NOT EXISTS lucky_draw_host_disputes_reporter
  ON torn_lucky_draw.host_disputes (reporter_id);

CREATE INDEX IF NOT EXISTS lucky_draw_host_disputes_reviewed_by
  ON torn_lucky_draw.host_disputes (reviewed_by)
  WHERE reviewed_by IS NOT NULL;

CREATE INDEX IF NOT EXISTS lucky_draw_host_feedback_reporter
  ON torn_lucky_draw.host_feedback (reporter_id);

COMMIT;
