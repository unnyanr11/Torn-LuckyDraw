BEGIN;

CREATE SCHEMA torn_lucky_draw;
REVOKE ALL ON SCHEMA torn_lucky_draw FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE torn_lucky_draw.campaigns (
  id uuid PRIMARY KEY,
  title text NOT NULL,
  description text NOT NULL,
  closes_at bigint NOT NULL,
  drawn_at bigint,
  winner_id bigint,
  winner_name text
);

CREATE TABLE torn_lucky_draw.entries (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  player_id bigint NOT NULL,
  player_name text NOT NULL,
  PRIMARY KEY (campaign_id, player_id)
);

CREATE TABLE torn_lucky_draw.sessions (
  token_hash text PRIMARY KEY,
  player_id bigint NOT NULL,
  player_name text NOT NULL,
  expires_at bigint NOT NULL
);

CREATE TABLE torn_lucky_draw.login_limits (
  client text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at bigint NOT NULL
);

CREATE INDEX campaigns_due ON torn_lucky_draw.campaigns(closes_at) WHERE drawn_at IS NULL;
CREATE INDEX sessions_expiry ON torn_lucky_draw.sessions(expires_at);
CREATE INDEX login_limits_expiry ON torn_lucky_draw.login_limits(expires_at);

ALTER TABLE torn_lucky_draw.campaigns ENABLE ROW LEVEL SECURITY;
ALTER TABLE torn_lucky_draw.entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE torn_lucky_draw.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE torn_lucky_draw.login_limits ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA torn_lucky_draw FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
