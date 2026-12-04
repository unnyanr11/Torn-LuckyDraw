BEGIN;

CREATE TABLE IF NOT EXISTS torn_lucky_draw.draw_reports (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  reporter_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id),
  details text NOT NULL CHECK (char_length(details) BETWEEN 10 AND 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  PRIMARY KEY (campaign_id, reporter_id)
);

ALTER TABLE torn_lucky_draw.draw_reports ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.draw_reports FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
