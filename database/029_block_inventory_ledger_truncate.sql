BEGIN;

-- Row-level UPDATE/DELETE guards do not fire for TRUNCATE. Block that
-- statement too, so the inventory ledger cannot be emptied in one operation.
CREATE OR REPLACE FUNCTION torn_lucky_draw.reject_inventory_movement_truncate()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, torn_lucky_draw
AS $$
BEGIN
  RAISE EXCEPTION 'Inventory movement records are append-only; TRUNCATE is prohibited.'
    USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS inventory_movements_no_truncate ON torn_lucky_draw.inventory_movements;
CREATE TRIGGER inventory_movements_no_truncate
BEFORE TRUNCATE ON torn_lucky_draw.inventory_movements
FOR EACH STATEMENT
EXECUTE FUNCTION torn_lucky_draw.reject_inventory_movement_truncate();

COMMIT;
