BEGIN;

-- Record when a refund task was queued so log scans can start at the correct
-- point in the recipient's history instead of relying on an arbitrary window.
ALTER TABLE torn_lucky_draw.refund_tasks
  ADD COLUMN IF NOT EXISTS refund_queued_at bigint NOT NULL DEFAULT
    (extract(epoch FROM clock_timestamp()) * 1000)::bigint;

UPDATE torn_lucky_draw.refund_tasks r
   SET refund_queued_at = coalesce(x.received_at, r.refund_queued_at)
  FROM torn_lucky_draw.receipts x
 WHERE x.campaign_id = r.campaign_id AND x.log_id = r.log_id;

COMMIT;
