-- Costs updated when an overseas PO is received, corrected later by its cargo.
--
-- On receipt an admin can update an item's RMB cost to the PO price, and its
-- peso cost to the PO price × rate + the cargo per piece from the last
-- shipment, averaged with the stock on hand.
--
-- overseas_po_item_costs remembers, per PO and item, how many pieces of the
-- PO are already in the item's cost and at what landed cost each. Applying
-- the PO's cargo later then corrects the cost by the difference instead of
-- averaging the same pieces in a second time (lib/receipt-cost.ts).

CREATE TABLE IF NOT EXISTS public.overseas_po_item_costs (
  po_id      UUID NOT NULL REFERENCES public.overseas_purchase_orders(id) ON DELETE CASCADE,
  item_id    UUID NOT NULL REFERENCES public.items(id) ON DELETE CASCADE,
  units      NUMERIC NOT NULL DEFAULT 0,
  landed     NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (po_id, item_id)
);

ALTER TABLE public.overseas_po_item_costs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins read PO item costs" ON public.overseas_po_item_costs;
CREATE POLICY "Admins read PO item costs" ON public.overseas_po_item_costs
  FOR SELECT TO authenticated
  USING (public.has_role(auth.uid(), 'admin'));
-- Written only through the functions below.

-- Receipt: RMB cost and/or averaged peso cost, per item.
--   rows: [{ item_id, rmb_cost?, new_cost?, units?, landed? }]
--   rmb_cost  set the item's RMB cost (and rate, for an RMB order)
--   new_cost  set the peso cost at the PO's branch; units and landed are the
--             pieces it costed and their landed cost each
CREATE OR REPLACE FUNCTION public.apply_receipt_costs(_po_id UUID, _rows JSONB)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid UUID := auth.uid();
  uemail TEXT;
  po RECORD;
  r JSONB;
  n INT := 0;
  v_units NUMERIC;
  v_landed NUMERIC;
BEGIN
  IF uid IS NULL OR NOT public.has_role(uid, 'admin') THEN
    RAISE EXCEPTION 'Admin role required to update costs';
  END IF;
  SELECT email INTO uemail FROM auth.users WHERE id = uid;

  SELECT o.id, o.po_number, o.currency, o.exchange_rate, o.branch_id, s.name AS supplier_name
    INTO po
    FROM public.overseas_purchase_orders o
    LEFT JOIN public.overseas_suppliers s ON s.id = o.supplier_id
   WHERE o.id = _po_id;
  IF po.id IS NULL THEN
    RAISE EXCEPTION 'Overseas PO not found';
  END IF;

  FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(_rows, '[]'::jsonb)) LOOP
    IF (r->>'item_id') IS NULL THEN
      CONTINUE;
    END IF;

    IF (r->>'rmb_cost') IS NOT NULL THEN
      UPDATE public.items SET
        cost_price_rmb = round((r->>'rmb_cost')::numeric, 4),
        rmb_rate       = CASE WHEN upper(po.currency) = 'RMB' AND po.exchange_rate > 0 THEN po.exchange_rate ELSE rmb_rate END,
        updated_at     = now()
       WHERE id = (r->>'item_id')::uuid;
    END IF;

    IF (r->>'new_cost') IS NOT NULL THEN
      IF po.branch_id IS NOT NULL THEN
        PERFORM public.record_branch_cost_change(
          (r->>'item_id')::uuid, po.branch_id,
          round((r->>'new_cost')::numeric, 4),
          'overseas_po_received',
          po.id, po.po_number, po.supplier_name, po.currency, po.exchange_rate,
          'Received on ' || po.po_number || ' (averaged with stock on hand, last cargo cost)',
          uid, uemail
        );
      ELSE
        PERFORM public.record_item_cost_change(
          (r->>'item_id')::uuid,
          round((r->>'new_cost')::numeric, 4),
          'overseas_po_received',
          po.id, po.po_number, po.supplier_name, po.currency, po.exchange_rate,
          'Received on ' || po.po_number || ' (averaged with stock on hand, last cargo cost)',
          uid, uemail
        );
      END IF;

      v_units  := GREATEST(COALESCE((r->>'units')::numeric, 0), 0);
      v_landed := COALESCE((r->>'landed')::numeric, 0);
      IF v_units > 0 THEN
        INSERT INTO public.overseas_po_item_costs (po_id, item_id, units, landed, updated_at)
        VALUES (po.id, (r->>'item_id')::uuid, v_units, v_landed, now())
        ON CONFLICT (po_id, item_id) DO UPDATE SET
          landed = CASE WHEN overseas_po_item_costs.units + EXCLUDED.units > 0
                        THEN (overseas_po_item_costs.units * overseas_po_item_costs.landed + EXCLUDED.units * EXCLUDED.landed)
                             / (overseas_po_item_costs.units + EXCLUDED.units)
                        ELSE EXCLUDED.landed END,
          units = overseas_po_item_costs.units + EXCLUDED.units,
          updated_at = now();
      END IF;
    END IF;

    n := n + 1;
  END LOOP;

  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_receipt_costs(UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_receipt_costs(UUID, JSONB) TO authenticated;

-- Cargo: as before, and now also records what the PO's pieces are costed at,
-- so a later receipt or a second apply does not average them in again.
--   rows gain costed_units: pieces of the PO the new cost includes.
CREATE OR REPLACE FUNCTION public.apply_landed_costs(_po_id UUID, _rows JSONB)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  uid UUID := auth.uid();
  uemail TEXT;
  po RECORD;
  r JSONB;
  n INT := 0;
BEGIN
  IF uid IS NULL OR NOT public.has_role(uid, 'admin') THEN
    RAISE EXCEPTION 'Admin role required to apply landed costs';
  END IF;
  SELECT email INTO uemail FROM auth.users WHERE id = uid;

  SELECT o.id, o.po_number, o.currency, o.exchange_rate, o.branch_id, s.name AS supplier_name
    INTO po
    FROM public.overseas_purchase_orders o
    LEFT JOIN public.overseas_suppliers s ON s.id = o.supplier_id
   WHERE o.id = _po_id;
  IF po.id IS NULL THEN
    RAISE EXCEPTION 'Overseas PO not found';
  END IF;

  FOR r IN SELECT * FROM jsonb_array_elements(COALESCE(_rows, '[]'::jsonb)) LOOP
    IF (r->>'item_id') IS NULL OR (r->>'new_cost') IS NULL THEN
      CONTINUE;
    END IF;

    IF po.branch_id IS NOT NULL THEN
      PERFORM public.record_branch_cost_change(
        (r->>'item_id')::uuid, po.branch_id,
        round((r->>'new_cost')::numeric, 4),
        'cargo_landed',
        po.id, po.po_number, po.supplier_name, po.currency, po.exchange_rate,
        'Landed cost from ' || po.po_number || ' (averaged with stock on hand)',
        uid, uemail
      );
    ELSE
      PERFORM public.record_item_cost_change(
        (r->>'item_id')::uuid,
        round((r->>'new_cost')::numeric, 4),
        'cargo_landed',
        po.id, po.po_number, po.supplier_name, po.currency, po.exchange_rate,
        'Landed cost from ' || po.po_number || ' (averaged with stock on hand)',
        uid, uemail
      );
    END IF;

    UPDATE public.items SET
      landed_cost_latest = COALESCE(round((r->>'landed_cost')::numeric, 4), landed_cost_latest),
      landed_cost_at     = now(),
      cost_price_rmb     = COALESCE((r->>'rmb_cost')::numeric, cost_price_rmb),
      cbm_per_unit       = COALESCE((r->>'cbm_per_unit')::numeric, cbm_per_unit),
      rmb_rate           = CASE WHEN upper(po.currency) = 'RMB' AND po.exchange_rate > 0 THEN po.exchange_rate ELSE rmb_rate END,
      cargo_cost_per_unit = COALESCE(round((r->>'cargo_per_unit')::numeric, 4), cargo_cost_per_unit),
      updated_at         = now()
     WHERE id = (r->>'item_id')::uuid;

    IF (r->>'costed_units') IS NOT NULL AND (r->>'landed_cost') IS NOT NULL THEN
      INSERT INTO public.overseas_po_item_costs (po_id, item_id, units, landed, updated_at)
      VALUES (po.id, (r->>'item_id')::uuid, GREATEST((r->>'costed_units')::numeric, 0), (r->>'landed_cost')::numeric, now())
      ON CONFLICT (po_id, item_id) DO UPDATE SET
        units = EXCLUDED.units, landed = EXCLUDED.landed, updated_at = now();
    END IF;

    n := n + 1;
  END LOOP;

  UPDATE public.overseas_po_cargo
     SET applied_at = now(), applied_by_email = uemail
   WHERE po_id = _po_id;

  RETURN n;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_landed_costs(UUID, JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.apply_landed_costs(UUID, JSONB) TO authenticated;
