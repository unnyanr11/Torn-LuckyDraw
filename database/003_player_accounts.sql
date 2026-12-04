BEGIN;

CREATE TABLE IF NOT EXISTS torn_lucky_draw.accounts (
  player_id bigint PRIMARY KEY CHECK (player_id > 0),
  player_name text NOT NULL CHECK (char_length(player_name) BETWEEN 1 AND 100)
);

ALTER TABLE torn_lucky_draw.accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.accounts FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
