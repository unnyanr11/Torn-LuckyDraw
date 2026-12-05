BEGIN;

-- Private financial allocation for cash-denominated pool campaigns only.
-- Item pools remain tracked as item quantities and are not assigned a guessed
-- cash value from market listings.
CREATE TABLE IF NOT EXISTS torn_lucky_draw.pool_allocations (
  campaign_id uuid PRIMARY KEY REFERENCES torn_lucky_draw.campaigns(id) ON DELETE CASCADE,
  currency text NOT NULL DEFAULT 'cash' CHECK (currency = 'cash'),
  total_entry_value bigint NOT NULL CHECK (total_entry_value >= 0),
  winner_distributed_value bigint NOT NULL CHECK (winner_distributed_value >= 0),
  remaining_value bigint NOT NULL CHECK (remaining_value >= 0),
  mediator_share_value bigint NOT NULL CHECK (mediator_share_value >= 0),
  host_share_value bigint NOT NULL CHECK (host_share_value >= 0),
  distribution_percentage numeric(7,2) NOT NULL CHECK (distribution_percentage >= 0 AND distribution_percentage <= 100),
  calculated_at bigint NOT NULL,
  CHECK (winner_distributed_value + remaining_value = total_entry_value),
  CHECK (mediator_share_value + host_share_value = remaining_value),
  CHECK (mediator_share_value = floor(remaining_value::numeric / 5))
);

CREATE INDEX IF NOT EXISTS lucky_draw_pool_allocations_calculated
  ON torn_lucky_draw.pool_allocations(calculated_at DESC);
ALTER TABLE torn_lucky_draw.pool_allocations ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.pool_allocations FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
