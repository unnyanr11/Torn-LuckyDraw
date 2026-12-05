BEGIN;

-- Keep item-entry receipt records for mediator campaigns permanently available
-- to the administrator inventory audit trail. Other completed transfer campaigns
-- retain the existing one-month receipt retention policy.
CREATE OR REPLACE FUNCTION torn_lucky_draw.purge_expired_transfer_logs()
RETURNS integer
LANGUAGE plpgsql
SET search_path = pg_catalog, torn_lucky_draw
AS $$
DECLARE
  removed integer := 0;
  receipt_count integer := 0;
BEGIN
  DELETE FROM torn_lucky_draw.sync_state s
  USING torn_lucky_draw.campaigns c
  WHERE s.campaign_id = c.id
    AND c.entry_mode = 'transfer'
    AND c.mediator_enabled IS DISTINCT FROM true
    AND (c.drawn_at IS NOT NULL OR c.cancelled_at IS NOT NULL)
    AND COALESCE(c.cancelled_at, c.closes_at, c.drawn_at)
        < (extract(epoch FROM (clock_timestamp() - interval '1 month')) * 1000)::bigint;

  WITH expired AS (
    SELECT c.id
      FROM torn_lucky_draw.campaigns c
     WHERE c.entry_mode = 'transfer'
       AND c.mediator_enabled IS DISTINCT FROM true
       AND (c.drawn_at IS NOT NULL OR c.cancelled_at IS NOT NULL)
       AND COALESCE(c.cancelled_at, c.closes_at, c.drawn_at)
           < (extract(epoch FROM (clock_timestamp() - interval '1 month')) * 1000)::bigint
  )
  DELETE FROM torn_lucky_draw.receipts r
  USING expired e
  WHERE r.campaign_id = e.id;

  GET DIAGNOSTICS receipt_count = ROW_COUNT;
  removed := receipt_count;
  RETURN removed;
END;
$$;

REVOKE ALL ON FUNCTION torn_lucky_draw.purge_expired_transfer_logs() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION torn_lucky_draw.purge_expired_transfer_logs() TO postgres;

COMMIT;
