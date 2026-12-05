BEGIN;

-- Campaign records are the audit trail for entry receipts, refunds, winners,
-- reports, and participant notifications. Never allow a host-side or accidental
-- SQL deletion to erase a campaign once any related activity exists.
CREATE OR REPLACE FUNCTION torn_lucky_draw.prevent_campaign_delete_with_history()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, torn_lucky_draw
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM torn_lucky_draw.entries WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.receipts WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.enrollments WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.winners WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.refund_tasks WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.sync_state WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.campaign_events WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.campaign_pauses WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.favorites WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.notifications WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.draw_reports WHERE campaign_id = OLD.id)
  THEN
    RAISE EXCEPTION USING
      ERRCODE = '23503',
      MESSAGE = 'This campaign has participant or audit history and cannot be deleted. Cancel it instead; the campaign and refund records will remain available.';
  END IF;

  RETURN OLD;
END;
$$;

REVOKE ALL ON FUNCTION torn_lucky_draw.prevent_campaign_delete_with_history()
  FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS lucky_draw_prevent_campaign_delete_with_history
  ON torn_lucky_draw.campaigns;

CREATE TRIGGER lucky_draw_prevent_campaign_delete_with_history
BEFORE DELETE ON torn_lucky_draw.campaigns
FOR EACH ROW
EXECUTE FUNCTION torn_lucky_draw.prevent_campaign_delete_with_history();

COMMIT;
