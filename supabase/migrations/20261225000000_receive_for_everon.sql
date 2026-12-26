-- Receiving overseas goods that are for Everon.
--
-- A line marked for_everon is received without going into IT Shoppe's stock.
-- Once paid goods arrive they stop counting as incoming, so with no stock
-- added Net Asset Value would drop. Everon owes their value instead: one
-- receivable per PO, kept here by the database so it cannot be forgotten.
--
--   what Everon owes = pieces received x unit cost x the PO's rate
--
-- The same figure the incoming value uses, so NAV does not move on receipt.
-- Cargo is not in it.

ALTER TABLE public.overseas_purchase_order_items
  ADD COLUMN IF NOT EXISTS for_everon boolean NOT NULL DEFAULT false;

ALTER TABLE public.manual_receivables
  ADD COLUMN IF NOT EXISTS person_name text,
  ADD COLUMN IF NOT EXISTS overseas_po_id uuid REFERENCES public.overseas_purchase_orders(id) ON DELETE SET NULL,
  -- The part of the amount worked out from the PO. The amount itself moves by
  -- the change in this, so a figure adjusted by hand stays adjusted.
  ADD COLUMN IF NOT EXISTS po_goods_amount numeric;
CREATE INDEX IF NOT EXISTS idx_manual_receivables_overseas_po
  ON public.manual_receivables (overseas_po_id) WHERE overseas_po_id IS NOT NULL;

COMMENT ON COLUMN public.overseas_purchase_order_items.for_everon IS 'Received for Everon: not added to stock, owed by Everon instead.';

-- p_pieces_changed: goods were received or undone, rather than a cost or the
-- rate being corrected. Corrections leave a PO alone once Everon has paid any
-- of it, so they never reopen a settled receivable.
CREATE OR REPLACE FUNCTION private.sync_everon_po_receivable(p_po_id uuid, p_pieces_changed boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_po     record;
  v_goods  numeric;
  v_paid   numeric;
  v_any_paid boolean;
  v_target numeric;
  v_open   record;
BEGIN
  -- Locked so two receipts at once cannot each add a receivable.
  SELECT id, po_number, exchange_rate INTO v_po
    FROM public.overseas_purchase_orders WHERE id = p_po_id FOR UPDATE;
  IF v_po.id IS NULL THEN RETURN; END IF;  -- the PO itself is being deleted

  SELECT round(coalesce(sum(coalesce(received_quantity, 0) * coalesce(unit_cost, 0)), 0)
               * coalesce(nullif(v_po.exchange_rate, 0), 1), 2)
    INTO v_goods
    FROM public.overseas_purchase_order_items
   WHERE po_id = p_po_id AND for_everon;

  SELECT coalesce(sum(po_goods_amount), 0), count(*) > 0 INTO v_paid, v_any_paid
    FROM public.manual_receivables WHERE overseas_po_id = p_po_id AND status = 'paid';
  IF v_any_paid AND NOT p_pieces_changed THEN RETURN; END IF;
  IF v_goods < v_paid - 0.01 THEN
    RAISE EXCEPTION 'Everon''s receivable for this PO is already marked paid, so this receipt can''t be undone.';
  END IF;
  v_target := greatest(v_goods - v_paid, 0);

  SELECT id, coalesce(po_goods_amount, 0) AS goods INTO v_open
    FROM public.manual_receivables
   WHERE overseas_po_id = p_po_id AND status <> 'paid'
   ORDER BY created_at, id LIMIT 1;

  IF v_target <= 0.01 THEN
    DELETE FROM public.manual_receivables WHERE overseas_po_id = p_po_id AND status <> 'paid';
  ELSIF v_open.id IS NULL THEN
    INSERT INTO public.manual_receivables
      (person_name, description, amount, po_goods_amount, overseas_po_id, status, notes)
    VALUES
      ('Everon', regexp_replace(v_po.po_number, '-{2,}', '-', 'g') || ' received for Everon',
       v_target, v_target, p_po_id, 'unpaid', 'Added when the overseas PO was received');
  ELSIF v_open.goods <> v_target THEN
    UPDATE public.manual_receivables
       SET amount = greatest(amount + v_target - v_open.goods, 0), po_goods_amount = v_target
     WHERE id = v_open.id;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION private.sync_everon_po_receivable(uuid, boolean) FROM PUBLIC;

CREATE OR REPLACE FUNCTION private.everon_po_line_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.for_everon AND coalesce(NEW.received_quantity, 0) > 0 THEN
      PERFORM private.sync_everon_po_receivable(NEW.po_id, true);
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF OLD.for_everon AND coalesce(OLD.received_quantity, 0) > 0 THEN
      PERFORM private.sync_everon_po_receivable(OLD.po_id, true);
    END IF;
  ELSIF (NEW.for_everon OR OLD.for_everon)
    AND (coalesce(NEW.received_quantity, 0) > 0 OR coalesce(OLD.received_quantity, 0) > 0)
    AND (NEW.for_everon, NEW.received_quantity, NEW.unit_cost)
        IS DISTINCT FROM (OLD.for_everon, OLD.received_quantity, OLD.unit_cost) THEN
    PERFORM private.sync_everon_po_receivable(
      NEW.po_id,
      (NEW.for_everon, NEW.received_quantity) IS DISTINCT FROM (OLD.for_everon, OLD.received_quantity));
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_everon_po_line_receivable ON public.overseas_purchase_order_items;
CREATE TRIGGER trg_everon_po_line_receivable
  AFTER INSERT OR UPDATE OR DELETE ON public.overseas_purchase_order_items
  FOR EACH ROW EXECUTE FUNCTION private.everon_po_line_changed();

CREATE OR REPLACE FUNCTION private.everon_po_changed()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- With the PO gone nothing is owed for it. One already paid is kept.
    DELETE FROM public.manual_receivables WHERE overseas_po_id = OLD.id AND status <> 'paid';
    RETURN OLD;
  END IF;
  IF EXISTS (SELECT 1 FROM public.overseas_purchase_order_items
              WHERE po_id = NEW.id AND for_everon AND received_quantity > 0) THEN
    PERFORM private.sync_everon_po_receivable(NEW.id, false);
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_everon_po_rate_receivable ON public.overseas_purchase_orders;
CREATE TRIGGER trg_everon_po_rate_receivable
  AFTER UPDATE OF exchange_rate ON public.overseas_purchase_orders
  FOR EACH ROW WHEN (NEW.exchange_rate IS DISTINCT FROM OLD.exchange_rate)
  EXECUTE FUNCTION private.everon_po_changed();

DROP TRIGGER IF EXISTS trg_everon_po_deleted_receivable ON public.overseas_purchase_orders;
CREATE TRIGGER trg_everon_po_deleted_receivable
  BEFORE DELETE ON public.overseas_purchase_orders
  FOR EACH ROW EXECUTE FUNCTION private.everon_po_changed();

-- Cargo applied to goods for Everon: kept so Everon can be sent it, without
-- touching the cost of IT Shoppe's own stock of the same item.
CREATE OR REPLACE FUNCTION public.record_everon_cargo(_po_id uuid, _rows jsonb)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL OR NOT public.has_role(auth.uid(), 'admin') THEN
    RAISE EXCEPTION 'Admin role required to apply landed costs';
  END IF;
  -- Not every database has this table; without it cargo is not sent to Everon.
  IF to_regclass('public.overseas_po_item_costs') IS NULL THEN RETURN; END IF;
  INSERT INTO public.overseas_po_item_costs (po_id, item_id, units, landed, updated_at)
  SELECT _po_id, (r->>'item_id')::uuid, greatest((r->>'units')::numeric, 0), (r->>'landed')::numeric, now()
    FROM jsonb_array_elements(coalesce(_rows, '[]'::jsonb)) r
  ON CONFLICT (po_id, item_id) DO UPDATE SET
    units = EXCLUDED.units, landed = EXCLUDED.landed, updated_at = now();
END;
$$;
REVOKE ALL ON FUNCTION public.record_everon_cargo(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_everon_cargo(uuid, jsonb) TO authenticated;

NOTIFY pgrst, 'reload schema';
