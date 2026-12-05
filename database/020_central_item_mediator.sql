BEGIN;

-- The platform mediator is the central custody account for item-based campaigns.
-- Existing campaigns retain their original transfer route; only newly configured
-- mediator campaigns opt into this flow.
ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS mediator_player_id bigint NOT NULL DEFAULT 4317919,
  ADD COLUMN IF NOT EXISTS mediator_prize_token text,
  ADD COLUMN IF NOT EXISTS mediator_prize_requirements jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(mediator_prize_requirements) = 'array'),
  ADD COLUMN IF NOT EXISTS mediator_prize_status text NOT NULL DEFAULT 'not_required'
    CHECK (mediator_prize_status IN ('not_required', 'awaiting_deposit', 'ready', 'review_required')),
  ADD COLUMN IF NOT EXISTS mediator_prize_deposited_at bigint;

CREATE UNIQUE INDEX IF NOT EXISTS lucky_draw_campaign_mediator_prize_token
  ON torn_lucky_draw.campaigns(mediator_prize_token)
  WHERE mediator_prize_token IS NOT NULL;

-- Separate log cursor: cash-entry campaigns still sync against the host while
-- fixed item prizes are independently received and verified by the mediator.
CREATE TABLE IF NOT EXISTS torn_lucky_draw.mediator_sync_state (
  campaign_id uuid PRIMARY KEY REFERENCES torn_lucky_draw.campaigns(id) ON DELETE CASCADE,
  owner_player_id bigint NOT NULL DEFAULT 4317919,
  parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
  checked_through bigint,
  has_more boolean NOT NULL DEFAULT true,
  last_sync_at bigint,
  last_error text
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.mediator_deposits (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  log_id text NOT NULL,
  sender_player_id bigint NOT NULL,
  received_at bigint NOT NULL,
  kind text NOT NULL CHECK (kind = 'item'),
  assets jsonb NOT NULL CHECK (jsonb_typeof(assets) = 'array'),
  message text NOT NULL,
  created_at bigint NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000)::bigint,
  PRIMARY KEY (campaign_id, log_id)
);

CREATE INDEX IF NOT EXISTS lucky_draw_mediator_deposits_campaign
  ON torn_lucky_draw.mediator_deposits(campaign_id, received_at, log_id);

-- For item-entry refunds, the outgoing transfer must come from the mediator;
-- cash-entry refunds continue to come from the campaign host.
ALTER TABLE torn_lucky_draw.refund_tasks
  ADD COLUMN IF NOT EXISTS refund_from_player_id bigint;

ALTER TABLE torn_lucky_draw.mediator_sync_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE torn_lucky_draw.mediator_deposits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.mediator_sync_state FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON torn_lucky_draw.mediator_deposits FROM PUBLIC, anon, authenticated, service_role;

COMMIT;