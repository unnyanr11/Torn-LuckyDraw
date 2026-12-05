BEGIN;
ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS mediator_enabled boolean NOT NULL DEFAULT false;
COMMIT;