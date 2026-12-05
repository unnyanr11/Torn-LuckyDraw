BEGIN;

CREATE TABLE torn_lucky_draw.host_dispute_activity (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  dispute_id uuid NOT NULL REFERENCES torn_lucky_draw.host_disputes(id) ON DELETE CASCADE,
  actor_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id),
  event_type text NOT NULL CHECK (event_type IN ('investigation_note', 'evidence_added', 'status_changed')),
  note text CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 4000),
  evidence_label text CHECK (evidence_label IS NULL OR char_length(evidence_label) BETWEEN 1 AND 160),
  evidence_url text CHECK (evidence_url IS NULL OR char_length(evidence_url) <= 2048),
  previous_status text CHECK (previous_status IS NULL OR previous_status IN ('open', 'under_review', 'substantiated', 'unsubstantiated')),
  new_status text CHECK (new_status IS NULL OR new_status IN ('open', 'under_review', 'substantiated', 'unsubstantiated')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (
    (event_type = 'investigation_note' AND note IS NOT NULL AND evidence_url IS NULL AND previous_status IS NULL AND new_status IS NULL)
    OR (event_type = 'evidence_added' AND evidence_url IS NOT NULL AND evidence_label IS NOT NULL AND previous_status IS NULL AND new_status IS NULL)
    OR (event_type = 'status_changed' AND previous_status IS NOT NULL AND new_status IS NOT NULL)
  )
);

CREATE INDEX host_dispute_activity_timeline_idx
  ON torn_lucky_draw.host_dispute_activity (dispute_id, created_at, id);

ALTER TABLE torn_lucky_draw.host_dispute_activity ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.host_dispute_activity FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
