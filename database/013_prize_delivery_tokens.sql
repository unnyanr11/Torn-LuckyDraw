BEGIN;

-- Each winner gets a stable, unique prize-delivery token. It is generated
-- when the winner row is created and is only returned to the campaign host.
ALTER TABLE torn_lucky_draw.winners
  ADD COLUMN IF NOT EXISTS prize_token text,
  ADD COLUMN IF NOT EXISTS prize_verified_at bigint,
  ADD COLUMN IF NOT EXISTS prize_received_log_id text;

UPDATE torn_lucky_draw.winners
   SET prize_token = 'PR-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 20))
 WHERE prize_token IS NULL;

ALTER TABLE torn_lucky_draw.winners
  ALTER COLUMN prize_token SET NOT NULL,
  ALTER COLUMN prize_token SET DEFAULT
    ('PR-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 20)));

CREATE UNIQUE INDEX IF NOT EXISTS lucky_draw_winners_prize_token
  ON torn_lucky_draw.winners(prize_token);

CREATE UNIQUE INDEX IF NOT EXISTS lucky_draw_winners_prize_received_log
  ON torn_lucky_draw.winners(player_id, prize_received_log_id)
  WHERE prize_received_log_id IS NOT NULL;

COMMIT;
