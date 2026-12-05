BEGIN;

ALTER TABLE torn_lucky_draw.refund_tasks
  ADD COLUMN IF NOT EXISTS refund_reminder_sent_at bigint,
  ADD COLUMN IF NOT EXISTS refund_escalated_at bigint;

CREATE INDEX IF NOT EXISTS refund_tasks_pending_age_idx
  ON torn_lucky_draw.refund_tasks (refund_queued_at)
  WHERE refund_verified_at IS NULL;

COMMIT;
