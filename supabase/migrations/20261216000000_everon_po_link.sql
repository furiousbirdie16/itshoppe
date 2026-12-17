-- IT Shoppe → Everon: overseas POs sent to Everon.
--
-- The "Send to Everon" button on an overseas PO asks Everon's itshoppe-link
-- function to create or update the matching Everon PO. Everon then reads the
-- PO from here with the shared Everon secret, so what lands in Everon is
-- always what this database holds, never what a browser claims.
--
-- On the PO we keep which Everon PO it became, and which lines were left out,
-- so the next send ticks the same lines.

ALTER TABLE public.overseas_purchase_orders
  ADD COLUMN IF NOT EXISTS everon_po_id text,
  ADD COLUMN IF NOT EXISTS everon_po_number text,
  ADD COLUMN IF NOT EXISTS everon_status text,
  ADD COLUMN IF NOT EXISTS everon_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS everon_excluded_line_ids uuid[] NOT NULL DEFAULT '{}';

-- One PO with its lines, as Everon needs it. Costs are as entered: the unit
-- cost in the PO's currency and the PO's rate. Cargo per unit is in pesos,
-- from the landed cost applied in "Cargo & landed costs", and is null until
-- that has been applied.
--
-- That landed cost lives in overseas_po_item_costs, which not every database
-- has. Without it the PO is still sent, with no cargo. PL/pgSQL plans each
-- query only when it first runs, so the branch naming the table is never
-- planned where the table is missing.
CREATE OR REPLACE FUNCTION public.everon_link_po(p_secret text, p_po_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_lines jsonb;
BEGIN
  IF NOT private.everon_secret_ok(p_secret) THEN
    RAISE EXCEPTION 'Everon link: wrong secret' USING ERRCODE = '28000';
  END IF;

  IF to_regclass('public.overseas_po_item_costs') IS NOT NULL THEN
    SELECT jsonb_agg(jsonb_build_object(
             'line_id',           li.id,
             'sku',               it.sku,
             'name',              coalesce(nullif(btrim(li.item_name), ''), it.name),
             'description',       coalesce(li.description, ''),
             'quantity',          li.quantity,
             'foreign_unit_cost', li.unit_cost,
             'cargo_per_unit',    CASE WHEN c.landed IS NOT NULL
                                       THEN greatest(c.landed - li.unit_cost * o.exchange_rate, 0)
                                  END
           ) ORDER BY li.created_at, li.id)
      INTO v_lines
      FROM public.overseas_purchase_order_items li
      JOIN public.overseas_purchase_orders o ON o.id = li.po_id
      LEFT JOIN public.items it ON it.id = li.item_id
      LEFT JOIN public.overseas_po_item_costs c ON c.po_id = li.po_id AND c.item_id = li.item_id
     WHERE li.po_id = p_po_id;
  ELSE
    SELECT jsonb_agg(jsonb_build_object(
             'line_id',           li.id,
             'sku',               it.sku,
             'name',              coalesce(nullif(btrim(li.item_name), ''), it.name),
             'description',       coalesce(li.description, ''),
             'quantity',          li.quantity,
             'foreign_unit_cost', li.unit_cost,
             'cargo_per_unit',    NULL
           ) ORDER BY li.created_at, li.id)
      INTO v_lines
      FROM public.overseas_purchase_order_items li
      LEFT JOIN public.items it ON it.id = li.item_id
     WHERE li.po_id = p_po_id;
  END IF;

  RETURN (
    SELECT jsonb_build_object(
      'itshoppe_po_id', o.id,
      'po_number',      o.po_number,
      'supplier_name',  s.name,
      'order_date',     o.order_date,
      'expected_date',  o.expected_delivery,
      'notes',          coalesce(o.notes, ''),
      'currency',       o.currency,
      'rate',           o.exchange_rate,
      'lines',          coalesce(v_lines, '[]'::jsonb)
    )
    FROM public.overseas_purchase_orders o
    LEFT JOIN public.overseas_suppliers s ON s.id = o.supplier_id
    WHERE o.id = p_po_id
  );
END;
$$;

REVOKE ALL ON FUNCTION public.everon_link_po(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.everon_link_po(text, uuid) TO anon, authenticated;
