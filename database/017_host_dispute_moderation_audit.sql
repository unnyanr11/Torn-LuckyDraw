BEGIN;

ALTER TABLE torn_lucky_draw.host_disputes
  ADD COLUMN reviewed_by bigint REFERENCES torn_lucky_draw.accounts(player_id);

CREATE INDEX host_disputes_status_created_idx
  ON torn_lucky_draw.host_disputes (status, created_at DESC);

-- Keep this moderation data in the private schema; no Data API role receives access.
ALTER TABLE torn_lucky_draw.host_disputes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.host_disputes FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
