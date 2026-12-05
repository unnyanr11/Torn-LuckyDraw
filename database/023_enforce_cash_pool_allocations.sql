BEGIN;

-- Defense in depth: financial allocations are valid only for cash-entry,
-- percentage-based pool campaigns. Fixed prizes and item-denominated pools
-- must never receive a cash allocation record.
CREATE OR REPLACE FUNCTION torn_lucky_draw.enforce_cash_pool_allocation_campaign()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  campaign_prize_mode text;
  campaign_entry_item text;
BEGIN
  SELECT prize_mode, entry_item
    INTO campaign_prize_mode, campaign_entry_item
    FROM torn_lucky_draw.campaigns
   WHERE id = NEW.campaign_id;

  IF NOT FOUND
     OR campaign_prize_mode <> 'pool'
     OR lower(coalesce(campaign_entry_item, '')) <> 'cash' THEN
    RAISE EXCEPTION 'Pool allocations are only allowed for cash-entry pool campaigns.'
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS enforce_cash_pool_allocation_campaign
  ON torn_lucky_draw.pool_allocations;

CREATE TRIGGER enforce_cash_pool_allocation_campaign
BEFORE INSERT OR UPDATE OF campaign_id
ON torn_lucky_draw.pool_allocations
FOR EACH ROW
EXECUTE FUNCTION torn_lucky_draw.enforce_cash_pool_allocation_campaign();

COMMIT;
