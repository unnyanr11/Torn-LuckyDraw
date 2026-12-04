BEGIN;

-- Preserve existing free-entry campaigns while enabling the full Torn Helper
-- campaign model for newly-created campaigns.
ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS entry_mode text NOT NULL DEFAULT 'free'
    CHECK (entry_mode IN ('free', 'transfer')),
  ADD COLUMN IF NOT EXISTS audience text NOT NULL DEFAULT 'all'
    CHECK (audience IN ('all', 'new_players', 'faction')),
  ADD COLUMN IF NOT EXISTS faction_id bigint,
  ADD COLUMN IF NOT EXISTS entry_token text UNIQUE,
  ADD COLUMN IF NOT EXISTS entry_verification text NOT NULL DEFAULT 'manual'
    CHECK (entry_verification IN ('manual', 'token')),
  ADD COLUMN IF NOT EXISTS entry_item text NOT NULL DEFAULT 'Cash',
  ADD COLUMN IF NOT EXISTS quantity_per_ticket bigint NOT NULL DEFAULT 1
    CHECK (quantity_per_ticket > 0),
  ADD COLUMN IF NOT EXISTS max_tickets_per_player integer NOT NULL DEFAULT 1
    CHECK (max_tickets_per_player BETWEEN 1 AND 1000000),
  ADD COLUMN IF NOT EXISTS prize_mode text NOT NULL DEFAULT 'fixed'
    CHECK (prize_mode IN ('pool', 'fixed')),
  ADD COLUMN IF NOT EXISTS prizes jsonb NOT NULL DEFAULT '[]'::jsonb
    CHECK (jsonb_typeof(prizes) = 'array'),
  ADD COLUMN IF NOT EXISTS deposit_mode text NOT NULL DEFAULT 'fixed'
    CHECK (deposit_mode IN ('legacy_minimum', 'fixed', 'range')),
  ADD COLUMN IF NOT EXISTS maximum_deposit bigint,
  ADD COLUMN IF NOT EXISTS minimum_entries integer NOT NULL DEFAULT 1
    CHECK (minimum_entries BETWEEN 1 AND 1000000),
  ADD COLUMN IF NOT EXISTS days_after_threshold integer
    CHECK (days_after_threshold BETWEEN 1 AND 365),
  ADD COLUMN IF NOT EXISTS threshold_reached_at bigint,
  ADD COLUMN IF NOT EXISTS closing_policy text NOT NULL DEFAULT 'fixed_date'
    CHECK (closing_policy IN ('fixed_date', 'entry_threshold')),
  ADD COLUMN IF NOT EXISTS reveal_at bigint,
  ADD COLUMN IF NOT EXISTS reveal_delay_hours integer NOT NULL DEFAULT 24
    CHECK (reveal_delay_hours BETWEEN 24 AND 168),
  ADD COLUMN IF NOT EXISTS cancelled_at bigint,
  ADD COLUMN IF NOT EXISTS cancellation_reason text,
  ADD COLUMN IF NOT EXISTS fair_entry_rules boolean NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS pool_quantity bigint NOT NULL DEFAULT 0
    CHECK (pool_quantity >= 0);

-- Threshold-based campaigns remain open-ended until their verified-entry threshold is reached.
ALTER TABLE torn_lucky_draw.campaigns ALTER COLUMN closes_at DROP NOT NULL;

UPDATE torn_lucky_draw.campaigns
SET entry_token = 'TH-' || upper(substr(md5(id::text), 1, 20))
WHERE entry_token IS NULL;

ALTER TABLE torn_lucky_draw.campaigns
  ALTER COLUMN entry_token SET NOT NULL;
ALTER TABLE torn_lucky_draw.campaigns
  ALTER COLUMN entry_token SET DEFAULT ('TH-' || upper(substr(md5(gen_random_uuid()::text), 1, 20)));

CREATE TABLE IF NOT EXISTS torn_lucky_draw.submissions (
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  player_id bigint NOT NULL,
  player_name text NOT NULL,
  quantity bigint NOT NULL CHECK (quantity > 0),
  tickets integer NOT NULL DEFAULT 1 CHECK (tickets > 0),
  transfer_reference text NOT NULL DEFAULT '',
  evidence text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  review_note text,
  verified_level integer,
  verified_faction_id bigint,
  one_player_rule boolean NOT NULL DEFAULT true,
  refund_reference text,
  refunded_at bigint,
  created_at bigint NOT NULL,
  UNIQUE (campaign_id, player_id, transfer_reference)
);

CREATE UNIQUE INDEX IF NOT EXISTS lucky_draw_one_player_entry
  ON torn_lucky_draw.submissions(campaign_id, player_id)
  WHERE one_player_rule AND status = 'approved';
CREATE INDEX IF NOT EXISTS lucky_draw_submissions_campaign
  ON torn_lucky_draw.submissions(campaign_id, status, created_at);
CREATE INDEX IF NOT EXISTS lucky_draw_submissions_player
  ON torn_lucky_draw.submissions(player_id, created_at DESC);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.receipts (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  log_id text NOT NULL,
  sender_player_id bigint NOT NULL,
  received_at bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('cash', 'item')),
  assets jsonb NOT NULL CHECK (jsonb_typeof(assets) = 'array'),
  message text NOT NULL,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'counted', 'refund', 'ignored')),
  reason text,
  created_at bigint NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000)::bigint,
  PRIMARY KEY (campaign_id, log_id)
);
CREATE INDEX IF NOT EXISTS lucky_draw_receipts_campaign
  ON torn_lucky_draw.receipts(campaign_id, received_at, log_id);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.sync_state (
  campaign_id uuid PRIMARY KEY REFERENCES torn_lucky_draw.campaigns(id),
  owner_player_id bigint NOT NULL,
  parameters jsonb NOT NULL DEFAULT '{}'::jsonb,
  checked_through bigint,
  has_more boolean NOT NULL DEFAULT true,
  last_sync_at bigint,
  last_error text
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.enrollments (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  player_id bigint NOT NULL,
  player_name text NOT NULL,
  enrolled_at bigint NOT NULL,
  verified_level integer,
  verified_faction_id bigint,
  PRIMARY KEY (campaign_id, player_id)
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.winners (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  prize_rank integer NOT NULL CHECK (prize_rank > 0),
  player_id bigint NOT NULL,
  player_name text NOT NULL,
  original_player_name text NOT NULL,
  prize_item text NOT NULL,
  quantity bigint NOT NULL CHECK (quantity >= 0),
  percentage numeric(7,2),
  payment_reference text,
  paid_at bigint,
  received_at bigint,
  name_corrected_at bigint,
  name_correction_reason text,
  PRIMARY KEY (campaign_id, prize_rank),
  UNIQUE (campaign_id, player_id)
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.refund_tasks (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  log_id text NOT NULL,
  sender_player_id bigint NOT NULL,
  kind text NOT NULL CHECK (kind IN ('cash', 'item')),
  assets jsonb NOT NULL CHECK (jsonb_typeof(assets) = 'array'),
  reason text NOT NULL,
  refunded_at bigint,
  refund_reference text,
  PRIMARY KEY (campaign_id, log_id)
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.refund_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id uuid NOT NULL,
  log_id text NOT NULL,
  assets jsonb NOT NULL CHECK (jsonb_typeof(assets) = 'array'),
  transfer_reference text NOT NULL,
  created_at bigint NOT NULL,
  FOREIGN KEY (campaign_id, log_id)
    REFERENCES torn_lucky_draw.refund_tasks(campaign_id, log_id)
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.name_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id uuid NOT NULL,
  prize_rank integer NOT NULL,
  old_name text NOT NULL,
  new_name text NOT NULL,
  reason text NOT NULL,
  changed_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.winner_override_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id uuid NOT NULL,
  prize_rank integer NOT NULL,
  previous_player_id bigint NOT NULL,
  replacement_player_id bigint NOT NULL,
  internal_reason text NOT NULL,
  changed_by bigint NOT NULL,
  changed_at bigint NOT NULL
);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.jobs (
  campaign_id uuid PRIMARY KEY REFERENCES torn_lucky_draw.campaigns(id),
  not_before bigint NOT NULL,
  lease_until bigint,
  lease_token uuid,
  attempts integer NOT NULL DEFAULT 0,
  last_error text
);
CREATE INDEX IF NOT EXISTS lucky_draw_jobs_due
  ON torn_lucky_draw.jobs(not_before, lease_until);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.api_credentials (
  player_id bigint PRIMARY KEY REFERENCES torn_lucky_draw.accounts(player_id),
  encrypted_key text NOT NULL,
  updated_at bigint NOT NULL
);

DO $$
DECLARE
  table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY[
    'submissions', 'receipts', 'sync_state', 'enrollments', 'winners',
    'refund_tasks', 'refund_events', 'name_audit', 'winner_override_audit',
    'jobs', 'api_credentials'
  ] LOOP
    EXECUTE format('ALTER TABLE torn_lucky_draw.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON torn_lucky_draw.%I FROM PUBLIC, anon, authenticated, service_role', table_name);
  END LOOP;
END $$;

COMMIT;
