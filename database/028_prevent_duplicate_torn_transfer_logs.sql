BEGIN;

-- Torn log IDs identify one external transfer globally. Campaign-scoped primary
-- keys still allow accidental reuse across campaigns, so serialize each ID and
-- reject cross-campaign or cross-ingestion-table reuse while allowing retries
-- of the same source row (the existing ON CONFLICT path remains idempotent).
CREATE OR REPLACE FUNCTION torn_lucky_draw.reject_duplicate_torn_transfer_log()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, torn_lucky_draw
AS $$
DECLARE
  duplicate_found boolean := false;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext(NEW.log_id), 0);

  IF TG_TABLE_NAME = 'receipts' THEN
    SELECT EXISTS (
      SELECT 1 FROM torn_lucky_draw.receipts r
       WHERE r.log_id = NEW.log_id AND r.campaign_id <> NEW.campaign_id
      UNION ALL
      SELECT 1 FROM torn_lucky_draw.mediator_deposits d
       WHERE d.log_id = NEW.log_id
    ) INTO duplicate_found;
  ELSIF TG_TABLE_NAME = 'mediator_deposits' THEN
    SELECT EXISTS (
      SELECT 1 FROM torn_lucky_draw.mediator_deposits d
       WHERE d.log_id = NEW.log_id AND d.campaign_id <> NEW.campaign_id
      UNION ALL
      SELECT 1 FROM torn_lucky_draw.receipts r
       WHERE r.log_id = NEW.log_id
    ) INTO duplicate_found;
  END IF;

  IF duplicate_found THEN
    RAISE EXCEPTION 'Torn transfer log % has already been recorded for another campaign or transfer purpose.', NEW.log_id
      USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS receipts_reject_duplicate_torn_log ON torn_lucky_draw.receipts;
CREATE TRIGGER receipts_reject_duplicate_torn_log
BEFORE INSERT ON torn_lucky_draw.receipts
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.reject_duplicate_torn_transfer_log();

DROP TRIGGER IF EXISTS mediator_deposits_reject_duplicate_torn_log ON torn_lucky_draw.mediator_deposits;
CREATE TRIGGER mediator_deposits_reject_duplicate_torn_log
BEFORE INSERT ON torn_lucky_draw.mediator_deposits
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.reject_duplicate_torn_transfer_log();

COMMIT;
