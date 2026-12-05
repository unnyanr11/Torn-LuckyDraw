BEGIN;

-- Receipt is proven only by the recipient's own incoming Torn log.
ALTER TABLE torn_lucky_draw.refund_tasks
  ADD COLUMN IF NOT EXISTS refund_verified_at bigint,
  ADD COLUMN IF NOT EXISTS refund_received_log_id text;

CREATE UNIQUE INDEX IF NOT EXISTS lucky_draw_refund_received_log
  ON torn_lucky_draw.refund_tasks(sender_player_id, refund_received_log_id)
  WHERE refund_received_log_id IS NOT NULL;

COMMIT;
