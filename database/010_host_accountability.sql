BEGIN;

ALTER TABLE torn_lucky_draw.draw_reports
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'reviewed_action', 'reviewed_no_action')),
  ADD COLUMN IF NOT EXISTS reviewed_by bigint REFERENCES torn_lucky_draw.accounts(player_id),
  ADD COLUMN IF NOT EXISTS resolution_note text;

CREATE INDEX IF NOT EXISTS draw_reports_status_created_idx
  ON torn_lucky_draw.draw_reports(status, created_at DESC);

COMMIT;
