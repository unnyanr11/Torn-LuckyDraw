ALTER TABLE torn_lucky_draw.campaigns
  ADD COLUMN IF NOT EXISTS creator_id bigint CHECK (creator_id > 0);
