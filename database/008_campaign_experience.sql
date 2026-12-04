BEGIN;

ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS paused_at bigint,
  ADD COLUMN IF NOT EXISTS winner_seed text,
  ADD COLUMN IF NOT EXISTS winner_seed_commitment text;

CREATE TABLE IF NOT EXISTS torn_lucky_draw.campaign_pauses (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id) ON DELETE CASCADE,
  paused_at bigint NOT NULL,
  resumed_at bigint,
  PRIMARY KEY (campaign_id, paused_at),
  CHECK (resumed_at IS NULL OR resumed_at > paused_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS lucky_draw_one_open_pause
  ON torn_lucky_draw.campaign_pauses(campaign_id) WHERE resumed_at IS NULL;

CREATE TABLE IF NOT EXISTS torn_lucky_draw.campaign_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id) ON DELETE CASCADE,
  actor_player_id bigint,
  event_type text NOT NULL,
  visibility text NOT NULL DEFAULT 'public' CHECK (visibility IN ('public','participant','host')),
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS lucky_draw_events_campaign
  ON torn_lucky_draw.campaign_events(campaign_id, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.favorites (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id) ON DELETE CASCADE,
  player_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id) ON DELETE CASCADE,
  created_at bigint NOT NULL,
  PRIMARY KEY (campaign_id, player_id)
);
CREATE INDEX IF NOT EXISTS lucky_draw_favorites_player
  ON torn_lucky_draw.favorites(player_id, created_at DESC);

CREATE TABLE IF NOT EXISTS torn_lucky_draw.notifications (
  id uuid PRIMARY KEY,
  player_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id) ON DELETE CASCADE,
  campaign_id uuid REFERENCES torn_lucky_draw.campaigns(id) ON DELETE CASCADE,
  event_type text NOT NULL,
  title text NOT NULL,
  message text NOT NULL,
  created_at bigint NOT NULL,
  read_at bigint,
  UNIQUE (player_id, campaign_id, event_type)
);
CREATE INDEX IF NOT EXISTS lucky_draw_notifications_inbox
  ON torn_lucky_draw.notifications(player_id, created_at DESC) WHERE read_at IS NULL;

DO $$
DECLARE table_name text;
BEGIN
  FOREACH table_name IN ARRAY ARRAY['campaign_pauses','campaign_events','favorites','notifications'] LOOP
    EXECUTE format('ALTER TABLE torn_lucky_draw.%I ENABLE ROW LEVEL SECURITY', table_name);
    EXECUTE format('REVOKE ALL ON torn_lucky_draw.%I FROM PUBLIC, anon, authenticated, service_role', table_name);
  END LOOP;
END $$;

COMMIT;
