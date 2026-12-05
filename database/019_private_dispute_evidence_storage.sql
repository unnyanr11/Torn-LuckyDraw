BEGIN;

ALTER TABLE torn_lucky_draw.host_dispute_activity
  ADD COLUMN evidence_storage_path text,
  ADD COLUMN evidence_mime_type text,
  ADD COLUMN evidence_size_bytes bigint;

ALTER TABLE torn_lucky_draw.host_dispute_activity
  DROP CONSTRAINT host_dispute_activity_check;

ALTER TABLE torn_lucky_draw.host_dispute_activity
  ADD CONSTRAINT host_dispute_activity_evidence_storage_check
  CHECK (
    (evidence_storage_path IS NULL OR char_length(evidence_storage_path) BETWEEN 1 AND 512)
    AND (evidence_mime_type IS NULL OR evidence_mime_type IN ('application/pdf', 'image/jpeg', 'image/png', 'image/webp'))
    AND (evidence_size_bytes IS NULL OR evidence_size_bytes BETWEEN 1 AND 8388608)
  );

ALTER TABLE torn_lucky_draw.host_dispute_activity
  ADD CONSTRAINT host_dispute_activity_event_shape_check
  CHECK (
    (event_type = 'investigation_note' AND note IS NOT NULL AND evidence_url IS NULL
      AND evidence_storage_path IS NULL AND evidence_mime_type IS NULL AND evidence_size_bytes IS NULL
      AND previous_status IS NULL AND new_status IS NULL)
    OR
    (event_type = 'evidence_added' AND evidence_label IS NOT NULL
      AND ((evidence_url IS NOT NULL AND evidence_storage_path IS NULL AND evidence_mime_type IS NULL AND evidence_size_bytes IS NULL)
        OR (evidence_url IS NULL AND evidence_storage_path IS NOT NULL AND evidence_mime_type IS NOT NULL AND evidence_size_bytes IS NOT NULL))
      AND previous_status IS NULL AND new_status IS NULL)
    OR
    (event_type = 'status_changed' AND previous_status IS NOT NULL AND new_status IS NOT NULL
      AND note IS NULL AND evidence_url IS NULL AND evidence_storage_path IS NULL
      AND evidence_mime_type IS NULL AND evidence_size_bytes IS NULL)
  );

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'private-dispute-evidence',
  'private-dispute-evidence',
  false,
  8388608,
  ARRAY['application/pdf', 'image/jpeg', 'image/png', 'image/webp']::text[]
)
ON CONFLICT (id) DO UPDATE
SET public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

COMMIT;
