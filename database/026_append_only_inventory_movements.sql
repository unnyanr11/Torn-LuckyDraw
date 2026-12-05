BEGIN;

CREATE TABLE IF NOT EXISTS torn_lucky_draw.inventory_movements (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  movement_key text NOT NULL UNIQUE,
  occurred_at bigint NOT NULL,
  movement_type text NOT NULL CHECK (movement_type IN (
    'received_entry', 'received_prize_deposit', 'reserved_for_winner',
    'refund_awaiting_verification', 'refund_verified', 'prize_delivered'
  )),
  item_id bigint NOT NULL CHECK (item_id > 0),
  item_name text NOT NULL,
  quantity bigint NOT NULL CHECK (quantity > 0),
  campaign_id uuid NOT NULL,
  campaign_title text NOT NULL,
  counterparty_player_id bigint,
  transaction_id text,
  source_transaction_id text,
  status text NOT NULL,
  details text NOT NULL,
  recorded_at bigint NOT NULL DEFAULT (extract(epoch FROM clock_timestamp()) * 1000)::bigint
);

CREATE INDEX IF NOT EXISTS lucky_draw_inventory_movements_occurred
  ON torn_lucky_draw.inventory_movements (occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS lucky_draw_inventory_movements_campaign
  ON torn_lucky_draw.inventory_movements (campaign_id, occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS lucky_draw_inventory_movements_type
  ON torn_lucky_draw.inventory_movements (movement_type, occurred_at DESC, id DESC);

ALTER TABLE torn_lucky_draw.inventory_movements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON torn_lucky_draw.inventory_movements FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION torn_lucky_draw.reject_inventory_movement_mutation()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, torn_lucky_draw
AS $$
BEGIN
  RAISE EXCEPTION 'Inventory movement records are append-only.'
    USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER inventory_movements_immutable
BEFORE UPDATE OR DELETE ON torn_lucky_draw.inventory_movements
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.reject_inventory_movement_mutation();

CREATE OR REPLACE FUNCTION torn_lucky_draw.capture_mediator_inventory_movement()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, torn_lucky_draw
AS $$
DECLARE
  campaign torn_lucky_draw.campaigns%ROWTYPE;
  asset jsonb;
  item_id_value bigint;
  item_name_value text;
  quantity_value bigint;
  occurred_value bigint;
  movement_value text;
  status_value text;
  detail_value text;
  counterparty_value bigint;
  transaction_value text;
  source_value text;
  winner_item_id bigint;
BEGIN
  IF TG_TABLE_NAME = 'receipts' THEN
    SELECT * INTO campaign FROM torn_lucky_draw.campaigns WHERE id = NEW.campaign_id;
    IF NOT FOUND OR campaign.mediator_enabled IS DISTINCT FROM true
       OR lower(coalesce(campaign.entry_item, '')) = 'cash'
       OR NEW.kind <> 'item' OR NEW.state <> 'counted' THEN
      RETURN NEW;
    END IF;
    FOR asset IN SELECT value FROM jsonb_array_elements(NEW.assets)
    LOOP
      item_id_value := (asset->>'item_id')::bigint;
      quantity_value := (asset->>'quantity')::bigint;
      IF item_id_value > 0 AND quantity_value > 0 THEN
        INSERT INTO torn_lucky_draw.inventory_movements
          (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
           campaign_id, campaign_title, counterparty_player_id, transaction_id,
           status, details)
        VALUES
          ('entry:' || NEW.campaign_id::text || ':' || NEW.log_id || ':' || item_id_value,
           NEW.received_at, 'received_entry', item_id_value,
           coalesce(nullif(campaign.entry_item, ''), 'Item #' || item_id_value),
           quantity_value, campaign.id, campaign.title, NEW.sender_player_id,
           NEW.log_id, 'verified_received', 'Verified item entry transfer')
        ON CONFLICT (movement_key) DO NOTHING;
      END IF;
    END LOOP;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'mediator_deposits' THEN
    SELECT * INTO campaign FROM torn_lucky_draw.campaigns WHERE id = NEW.campaign_id;
    IF NOT FOUND OR campaign.mediator_enabled IS DISTINCT FROM true THEN RETURN NEW; END IF;
    FOR asset IN SELECT value FROM jsonb_array_elements(NEW.assets)
    LOOP
      item_id_value := (asset->>'item_id')::bigint;
      quantity_value := (asset->>'quantity')::bigint;
      SELECT req.value->>'item' INTO item_name_value
        FROM jsonb_array_elements(campaign.mediator_prize_requirements) req(value)
       WHERE (req.value->>'item_id')::bigint = item_id_value LIMIT 1;
      IF item_id_value > 0 AND quantity_value > 0 THEN
        INSERT INTO torn_lucky_draw.inventory_movements
          (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
           campaign_id, campaign_title, counterparty_player_id, transaction_id,
           status, details)
        VALUES
          ('deposit:' || NEW.campaign_id::text || ':' || NEW.log_id || ':' || item_id_value,
           NEW.received_at, 'received_prize_deposit', item_id_value,
           coalesce(item_name_value, 'Item #' || item_id_value), quantity_value,
           campaign.id, campaign.title, NEW.sender_player_id, NEW.log_id,
           'verified_received', 'Verified fixed-prize deposit')
        ON CONFLICT (movement_key) DO NOTHING;
    END LOOP;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'winners' THEN
    SELECT * INTO campaign FROM torn_lucky_draw.campaigns WHERE id = NEW.campaign_id;
    IF NOT FOUND OR campaign.mediator_enabled IS DISTINCT FROM true
       OR lower(NEW.prize_item) = 'cash' THEN RETURN NEW; END IF;
    winner_item_id := CASE WHEN lower(NEW.prize_item) = lower(campaign.entry_item)
      THEN campaign.entry_item_id ELSE NULL END;
    IF winner_item_id IS NULL THEN
      SELECT (req.value->>'item_id')::bigint INTO winner_item_id
        FROM jsonb_array_elements(campaign.mediator_prize_requirements) req(value)
       WHERE lower(req.value->>'item') = lower(NEW.prize_item) LIMIT 1;
    END IF;
    IF winner_item_id IS NULL THEN RETURN NEW; END IF;
    IF NEW.prize_verified_at IS NULL AND campaign.cancelled_at IS NULL THEN
      INSERT INTO torn_lucky_draw.inventory_movements
        (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
         campaign_id, campaign_title, counterparty_player_id, status, details)
      VALUES
        ('reserve:' || NEW.campaign_id::text || ':' || NEW.prize_rank || ':' || winner_item_id,
         coalesce(campaign.drawn_at, campaign.created_at), 'reserved_for_winner',
         winner_item_id, NEW.prize_item, NEW.quantity, campaign.id, campaign.title,
         NEW.player_id, 'reserved', 'Winner prize reserved; awaiting verified delivery')
      ON CONFLICT (movement_key) DO NOTHING;
    ELSIF NEW.prize_verified_at IS NOT NULL THEN
      INSERT INTO torn_lucky_draw.inventory_movements
        (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
         campaign_id, campaign_title, counterparty_player_id, transaction_id,
         status, details)
      VALUES
        ('delivery:' || NEW.campaign_id::text || ':' || NEW.prize_rank || ':' || winner_item_id,
         NEW.prize_verified_at, 'prize_delivered', winner_item_id, NEW.prize_item,
         NEW.quantity, campaign.id, campaign.title, NEW.player_id,
         NEW.prize_received_log_id, 'verified_delivered',
         'Winner delivery verified by incoming Torn log')
      ON CONFLICT (movement_key) DO NOTHING;
    END IF;
    RETURN NEW;
  ELSIF TG_TABLE_NAME = 'refund_tasks' THEN
    IF NEW.kind <> 'item' THEN RETURN NEW; END IF;
    SELECT * INTO campaign FROM torn_lucky_draw.campaigns WHERE id = NEW.campaign_id;
    IF NOT FOUND OR campaign.mediator_enabled IS DISTINCT FROM true
       OR coalesce(NEW.refund_from_player_id, campaign.creator_id) <> 4317919 THEN
      RETURN NEW;
    END IF;
    FOR asset IN SELECT value FROM jsonb_array_elements(NEW.assets)
    LOOP
      item_id_value := (asset->>'item_id')::bigint;
      quantity_value := (asset->>'quantity')::bigint;
      item_name_value := CASE WHEN item_id_value = campaign.entry_item_id
        THEN campaign.entry_item ELSE 'Item #' || item_id_value END;
      IF NEW.refund_verified_at IS NULL THEN
        movement_value := 'refund_awaiting_verification';
        occurred_value := NEW.refund_queued_at;
        status_value := 'awaiting_verification';
        detail_value := 'Refund queued; awaiting recipient-side Torn log';
        transaction_value := NULL;
      ELSE
        movement_value := 'refund_verified';
        occurred_value := NEW.refund_verified_at;
        status_value := 'verified';
        detail_value := 'Refund verified by recipient incoming Torn log';
        transaction_value := NEW.refund_received_log_id;
      END IF;
      IF item_id_value > 0 AND quantity_value > 0 THEN
        INSERT INTO torn_lucky_draw.inventory_movements
          (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
           campaign_id, campaign_title, counterparty_player_id, transaction_id,
           source_transaction_id, status, details)
        VALUES
          (movement_value || ':' || NEW.campaign_id::text || ':' || NEW.log_id || ':' || item_id_value,
           occurred_value, movement_value, item_id_value, item_name_value, quantity_value,
           campaign.id, campaign.title, NEW.sender_player_id, transaction_value,
           NEW.log_id, status_value, detail_value)
        ON CONFLICT (movement_key) DO NOTHING;
      END IF;
    END LOOP;
    RETURN NEW;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inventory_capture_receipts
AFTER INSERT OR UPDATE OF state ON torn_lucky_draw.receipts
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.capture_mediator_inventory_movement();

CREATE TRIGGER inventory_capture_mediator_deposits
AFTER INSERT ON torn_lucky_draw.mediator_deposits
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.capture_mediator_inventory_movement();

CREATE TRIGGER inventory_capture_winners
AFTER INSERT OR UPDATE OF prize_verified_at ON torn_lucky_draw.winners
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.capture_mediator_inventory_movement();

CREATE TRIGGER inventory_capture_refunds
AFTER INSERT OR UPDATE OF refund_verified_at ON torn_lucky_draw.refund_tasks
FOR EACH ROW EXECUTE FUNCTION torn_lucky_draw.capture_mediator_inventory_movement();

-- Backfill existing movements so the audit table starts with the available history.
INSERT INTO torn_lucky_draw.inventory_movements
  (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
   campaign_id, campaign_title, counterparty_player_id, transaction_id, status, details)
SELECT 'entry:' || r.campaign_id::text || ':' || r.log_id || ':' || (a.value->>'item_id'),
       r.received_at, 'received_entry', (a.value->>'item_id')::bigint, c.entry_item,
       (a.value->>'quantity')::bigint, c.id, c.title, r.sender_player_id,
       r.log_id, 'verified_received', 'Verified item entry transfer'
  FROM torn_lucky_draw.receipts r
  JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
  CROSS JOIN LATERAL jsonb_array_elements(r.assets) a(value)
 WHERE c.mediator_enabled = true AND lower(coalesce(c.entry_item, '')) <> 'cash'
   AND r.kind = 'item' AND r.state = 'counted'
ON CONFLICT (movement_key) DO NOTHING;

INSERT INTO torn_lucky_draw.inventory_movements
  (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
   campaign_id, campaign_title, counterparty_player_id, transaction_id, status, details)
SELECT 'deposit:' || d.campaign_id::text || ':' || d.log_id || ':' || (a.value->>'item_id'),
       d.received_at, 'received_prize_deposit', (a.value->>'item_id')::bigint,
       coalesce(req.value->>'item', 'Item #' || (a.value->>'item_id')),
       (a.value->>'quantity')::bigint, c.id, c.title, d.sender_player_id,
       d.log_id, 'verified_received', 'Verified fixed-prize deposit'
  FROM torn_lucky_draw.mediator_deposits d
  JOIN torn_lucky_draw.campaigns c ON c.id = d.campaign_id
  CROSS JOIN LATERAL jsonb_array_elements(d.assets) a(value)
  LEFT JOIN LATERAL (
    SELECT value FROM jsonb_array_elements(c.mediator_prize_requirements) req(value)
     WHERE (value->>'item_id')::bigint = (a.value->>'item_id')::bigint LIMIT 1
  ) req ON true
 WHERE c.mediator_enabled = true
ON CONFLICT (movement_key) DO NOTHING;

INSERT INTO torn_lucky_draw.inventory_movements
  (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
   campaign_id, campaign_title, counterparty_player_id, status, details)
SELECT 'reserve:' || w.campaign_id::text || ':' || w.prize_rank || ':' || item_id_value,
       coalesce(c.drawn_at, c.created_at), 'reserved_for_winner', item_id_value,
       w.prize_item, w.quantity, c.id, c.title, w.player_id,
       'reserved', 'Winner prize reserved; awaiting verified delivery'
  FROM torn_lucky_draw.winners w
  JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
  CROSS JOIN LATERAL (
    SELECT coalesce(
      CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
      (SELECT (req.value->>'item_id')::bigint
         FROM jsonb_array_elements(c.mediator_prize_requirements) req(value)
        WHERE lower(req.value->>'item') = lower(w.prize_item) LIMIT 1)
    ) AS item_id_value
  ) item
 WHERE c.mediator_enabled = true AND lower(w.prize_item) <> 'cash'
   AND w.prize_verified_at IS NULL AND c.cancelled_at IS NULL
   AND item.item_id_value IS NOT NULL
ON CONFLICT (movement_key) DO NOTHING;

INSERT INTO torn_lucky_draw.inventory_movements
  (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
   campaign_id, campaign_title, counterparty_player_id, transaction_id,
   source_transaction_id, status, details)
SELECT 'refund_awaiting_verification:' || r.campaign_id::text || ':' || r.log_id || ':' || (a.value->>'item_id'),
       r.refund_queued_at, 'refund_awaiting_verification',
       (a.value->>'item_id')::bigint,
       coalesce(CASE WHEN (a.value->>'item_id')::bigint = c.entry_item_id THEN c.entry_item END,
                'Item #' || (a.value->>'item_id')),
       (a.value->>'quantity')::bigint, c.id, c.title, r.sender_player_id,
       NULL, r.log_id, 'awaiting_verification', 'Refund queued; awaiting recipient-side Torn log'
  FROM torn_lucky_draw.refund_tasks r
  JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
  CROSS JOIN LATERAL jsonb_array_elements(r.assets) a(value)
 WHERE r.kind = 'item' AND c.mediator_enabled = true
   AND coalesce(r.refund_from_player_id, c.creator_id) = 4317919
   AND r.refund_verified_at IS NULL
ON CONFLICT (movement_key) DO NOTHING;

INSERT INTO torn_lucky_draw.inventory_movements
  (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
   campaign_id, campaign_title, counterparty_player_id, transaction_id,
   source_transaction_id, status, details)
SELECT 'refund_verified:' || r.campaign_id::text || ':' || r.log_id || ':' || (a.value->>'item_id'),
       r.refund_verified_at, 'refund_verified',
       (a.value->>'item_id')::bigint,
       coalesce(CASE WHEN (a.value->>'item_id')::bigint = c.entry_item_id THEN c.entry_item END,
                'Item #' || (a.value->>'item_id')),
       (a.value->>'quantity')::bigint, c.id, c.title, r.sender_player_id,
       r.refund_received_log_id, r.log_id, 'verified', 'Refund verified by recipient incoming Torn log'
  FROM torn_lucky_draw.refund_tasks r
  JOIN torn_lucky_draw.campaigns c ON c.id = r.campaign_id
  CROSS JOIN LATERAL jsonb_array_elements(r.assets) a(value)
 WHERE r.kind = 'item' AND c.mediator_enabled = true
   AND coalesce(r.refund_from_player_id, c.creator_id) = 4317919
   AND r.refund_verified_at IS NOT NULL
ON CONFLICT (movement_key) DO NOTHING;

INSERT INTO torn_lucky_draw.inventory_movements
  (movement_key, occurred_at, movement_type, item_id, item_name, quantity,
   campaign_id, campaign_title, counterparty_player_id, transaction_id, status, details)
SELECT 'delivery:' || w.campaign_id::text || ':' || w.prize_rank || ':' || item.item_id_value,
       w.prize_verified_at, 'prize_delivered', item.item_id_value, w.prize_item,
       w.quantity, c.id, c.title, w.player_id, w.prize_received_log_id,
       'verified_delivered', 'Winner delivery verified by incoming Torn log'
  FROM torn_lucky_draw.winners w
  JOIN torn_lucky_draw.campaigns c ON c.id = w.campaign_id
  CROSS JOIN LATERAL (
    SELECT coalesce(
      CASE WHEN lower(w.prize_item) = lower(c.entry_item) THEN c.entry_item_id END,
      (SELECT (req.value->>'item_id')::bigint
         FROM jsonb_array_elements(c.mediator_prize_requirements) req(value)
        WHERE lower(req.value->>'item') = lower(w.prize_item) LIMIT 1)
    ) AS item_id_value
  ) item
 WHERE c.mediator_enabled = true AND lower(w.prize_item) <> 'cash'
   AND w.prize_verified_at IS NOT NULL AND item.item_id_value IS NOT NULL
ON CONFLICT (movement_key) DO NOTHING;

COMMIT;
