BEGIN;

ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS entry_item_id bigint,
  ADD COLUMN IF NOT EXISTS created_at bigint NOT NULL DEFAULT
    (extract(epoch FROM clock_timestamp()) * 1000)::bigint;

ALTER TABLE torn_lucky_draw.receipts
  DROP CONSTRAINT IF EXISTS receipts_state_check;
ALTER TABLE torn_lucky_draw.receipts
  ADD CONSTRAINT receipts_state_check
  CHECK (state IN ('pending', 'awaiting_eligibility', 'counted', 'refund', 'ignored'));

CREATE INDEX IF NOT EXISTS lucky_draw_receipts_pending
  ON torn_lucky_draw.receipts(campaign_id, received_at, log_id)
  WHERE state IN ('pending', 'awaiting_eligibility');

COMMIT;
