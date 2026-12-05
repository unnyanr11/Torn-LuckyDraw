BEGIN;

-- A campaign with financial or participation activity is an audit record.
-- Hosts must cancel it instead of hard-deleting it; cancellation preserves
-- entries, refund obligations, winners and the public event history.
CREATE OR REPLACE FUNCTION torn_lucky_draw.prevent_campaign_delete_with_activity()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM torn_lucky_draw.entries WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.submissions WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.receipts WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.refund_tasks WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.winners WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.refund_events WHERE campaign_id = OLD.id)
     OR EXISTS (SELECT 1 FROM torn_lucky_draw.campaign_events WHERE campaign_id = OLD.id)
  THEN
    RAISE EXCEPTION 'Campaigns with participation or financial activity cannot be deleted. Cancel the campaign instead.'
      USING ERRCODE = '23503';
  END IF;

  RETURN OLD;
END;
$$;

DROP TRIGGER IF EXISTS protect_campaign_activity_from_delete ON torn_lucky_draw.campaigns;
CREATE TRIGGER protect_campaign_activity_from_delete
BEFORE DELETE ON torn_lucky_draw.campaigns
FOR EACH ROW
EXECUTE FUNCTION torn_lucky_draw.prevent_campaign_delete_with_activity();

COMMIT;
