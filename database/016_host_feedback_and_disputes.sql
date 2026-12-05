BEGIN;

CREATE TABLE torn_lucky_draw.host_feedback (
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  reporter_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id),
  host_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id),
  rating smallint NOT NULL CHECK (rating BETWEEN 1 AND 5),
  private_note text NOT NULL DEFAULT '' CHECK (char_length(private_note) <= 1000),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (campaign_id, reporter_id),
  CHECK (reporter_id <> host_id)
);

CREATE INDEX host_feedback_host_created_idx
  ON torn_lucky_draw.host_feedback (host_id, created_at DESC);

CREATE TABLE torn_lucky_draw.host_disputes (
  id uuid PRIMARY KEY,
  campaign_id uuid NOT NULL REFERENCES torn_lucky_draw.campaigns(id),
  reporter_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id),
  host_id bigint NOT NULL REFERENCES torn_lucky_draw.accounts(player_id),
  category text NOT NULL CHECK (category IN (
    'prize_not_received', 'refund_not_received', 'entry_issue',
    'fairness_concern', 'communication', 'other'
  )),
  details text NOT NULL CHECK (char_length(details) BETWEEN 10 AND 2000),
  status text NOT NULL DEFAULT 'open' CHECK (status IN (
    'open', 'under_review', 'substantiated', 'unsubstantiated'
  )),
  admin_note text NOT NULL DEFAULT '' CHECK (char_length(admin_note) <= 2000),
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  CHECK (reporter_id <> host_id),
  UNIQUE (campaign_id, reporter_id)
);

CREATE INDEX host_disputes_host_status_created_idx
  ON torn_lucky_draw.host_disputes (host_id, status, created_at DESC);
CREATE INDEX host_disputes_review_queue_idx
  ON torn_lucky_draw.host_disputes (created_at)
  WHERE status IN ('open', 'under_review');

ALTER TABLE torn_lucky_draw.host_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE torn_lucky_draw.host_disputes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.host_feedback, torn_lucky_draw.host_disputes
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;