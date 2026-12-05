BEGIN;

-- Cover the high-frequency campaign, participant, refund, notification and
-- mediator audit queries. Partial indexes keep indexes small for pending work.
CREATE INDEX IF NOT EXISTS lucky_draw_campaigns_created_id
  ON torn_lucky_draw.campaigns (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS lucky_draw_campaigns_active_closes
  ON torn_lucky_draw.campaigns (closes_at, id)
  WHERE drawn_at IS NULL AND cancelled_at IS NULL;

CREATE INDEX IF NOT EXISTS lucky_draw_entries_campaign_player
  ON torn_lucky_draw.entries (campaign_id, player_id);

CREATE INDEX IF NOT EXISTS lucky_draw_submissions_campaign_status_created
  ON torn_lucky_draw.submissions (campaign_id, status, created_at, id);

CREATE INDEX IF NOT EXISTS lucky_draw_submissions_campaign_player
  ON torn_lucky_draw.submissions (campaign_id, player_id);

CREATE INDEX IF NOT EXISTS lucky_draw_enrollments_campaign_player
  ON torn_lucky_draw.enrollments (campaign_id, player_id);

CREATE INDEX IF NOT EXISTS lucky_draw_receipts_campaign_received
  ON torn_lucky_draw.receipts (campaign_id, received_at DESC, log_id);

CREATE INDEX IF NOT EXISTS lucky_draw_receipts_campaign_sender_received
  ON torn_lucky_draw.receipts (campaign_id, sender_player_id, received_at DESC);

CREATE INDEX IF NOT EXISTS lucky_draw_receipts_pending_campaign_received
  ON torn_lucky_draw.receipts (campaign_id, received_at, log_id)
  WHERE state = 'awaiting_eligibility';

CREATE INDEX IF NOT EXISTS lucky_draw_refund_tasks_pending
  ON torn_lucky_draw.refund_tasks (refund_queued_at, campaign_id, log_id)
  WHERE refund_verified_at IS NULL;

CREATE INDEX IF NOT EXISTS lucky_draw_refund_tasks_campaign_status
  ON torn_lucky_draw.refund_tasks (campaign_id, refund_verified_at, log_id);

CREATE INDEX IF NOT EXISTS lucky_draw_winners_pending_delivery
  ON torn_lucky_draw.winners (campaign_id, prize_rank)
  WHERE prize_verified_at IS NULL;

CREATE INDEX IF NOT EXISTS lucky_draw_notifications_player_created
  ON torn_lucky_draw.notifications (player_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS lucky_draw_campaign_events_campaign_visibility_created
  ON torn_lucky_draw.campaign_events (campaign_id, visibility, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS lucky_draw_host_disputes_status_created
  ON torn_lucky_draw.host_disputes (status, created_at DESC);

CREATE INDEX IF NOT EXISTS lucky_draw_host_disputes_host_created
  ON torn_lucky_draw.host_disputes (host_id, created_at DESC);

CREATE INDEX IF NOT EXISTS lucky_draw_host_dispute_activity_dispute_created
  ON torn_lucky_draw.host_dispute_activity (dispute_id, created_at, id);

CREATE INDEX IF NOT EXISTS lucky_draw_mediator_deposits_received
  ON torn_lucky_draw.mediator_deposits (received_at DESC, campaign_id, log_id);

COMMIT;
