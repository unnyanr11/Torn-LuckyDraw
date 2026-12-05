BEGIN;

-- Cover foreign-key lookups used when parent rows are updated/deleted and
-- when related reports, notifications, and refund events are queried.
CREATE INDEX IF NOT EXISTS lucky_draw_draw_reports_reporter_id
  ON torn_lucky_draw.draw_reports (reporter_id);

CREATE INDEX IF NOT EXISTS lucky_draw_notifications_campaign_id
  ON torn_lucky_draw.notifications (campaign_id);

CREATE INDEX IF NOT EXISTS lucky_draw_refund_events_campaign_log
  ON torn_lucky_draw.refund_events (campaign_id, log_id);

COMMIT;
