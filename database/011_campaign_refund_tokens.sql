BEGIN;

ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS refund_token text;

UPDATE torn_lucky_draw.campaigns
SET refund_token = 'RF-' || upper(substr(md5(random()::text || clock_timestamp()::text || id::text), 1, 20))
WHERE entry_mode = 'transfer' AND refund_token IS NULL;

ALTER TABLE torn_lucky_draw.campaigns
  ADD CONSTRAINT campaigns_refund_token_check
  CHECK (entry_mode <> 'transfer' OR refund_token ~ '^RF-[A-F0-9]{20}

ALTER TABLE torn_lucky_draw.refund_tasks
  ADD COLUMN IF NOT EXISTS created_at bigint NOT NULL DEFAULT
    (extract(epoch FROM clock_timestamp()) * 1000)::bigint;

CREATE INDEX IF NOT EXISTS refund_tasks_pending_player
  ON torn_lucky_draw.refund_tasks(campaign_id, sender_player_id, created_at)
  WHERE refunded_at IS NULL;

COMMIT;
);

ALTER TABLE torn_lucky_draw.refund_tasks
  ADD COLUMN IF NOT EXISTS created_at bigint NOT NULL DEFAULT
    (extract(epoch FROM clock_timestamp()) * 1000)::bigint;

CREATE INDEX IF NOT EXISTS refund_tasks_pending_player
  ON torn_lucky_draw.refund_tasks(campaign_id, sender_player_id, created_at)
  WHERE refunded_at IS NULL;

COMMIT;
