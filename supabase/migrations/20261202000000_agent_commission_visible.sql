-- Agents see their own commission again.
--
-- Undoes 20261128000000_agent_commission_sales_only: a staff member tied to a
-- sales agent sees their own codes, rates, commission, deductions and saved
-- months (read only). Only admins change any of it, and profit and cost stay
-- admins only (invoice_item_financials is unchanged).

DROP POLICY IF EXISTS "Agents read own commission adjustments" ON public.commission_adjustments;
CREATE POLICY "Agents read own commission adjustments" ON public.commission_adjustments
  FOR SELECT TO authenticated USING (public.can_see_agent_commission(agent_id));

DROP POLICY IF EXISTS "Agents read own commission closings" ON public.commission_closings;
CREATE POLICY "Agents read own commission closings" ON public.commission_closings
  FOR SELECT TO authenticated USING (public.can_see_agent_commission(agent_id));

DROP POLICY IF EXISTS "Signed in read commission rates" ON public.commission_rates;
CREATE POLICY "Signed in read commission rates" ON public.commission_rates
  FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "Signed in read commission categories" ON public.commission_categories;
CREATE POLICY "Signed in read commission categories" ON public.commission_categories
  FOR SELECT TO authenticated USING (true);

-- The calculation, with nothing blanked for the agent.
DROP FUNCTION IF EXISTS public.commission_lines(UUID, DATE);
CREATE OR REPLACE FUNCTION public.commission_lines(p_agent_id UUID, p_month DATE)
RETURNS TABLE (
  invoice_id UUID,
  invoice_number TEXT,
  invoice_date DATE,
  paid_on DATE,
  customer_id UUID,
  customer TEXT,
  payment_method TEXT,
  payment_account TEXT,
  line_id UUID,
  item_id UUID,
  item_name TEXT,
  category TEXT,
  quantity NUMERIC,
  unit_price NUMERIC,
  dp NUMERIC,
  dp2 NUMERIC,
  code TEXT,
  rate NUMERIC,
  sales NUMERIC,
  commission NUMERIC,
  problems TEXT[]
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
#variable_conflict use_column
DECLARE
  v_from DATE := date_trunc('month', p_month)::date;
  v_to DATE := (date_trunc('month', p_month) + INTERVAL '1 month')::date;
BEGIN
  IF NOT public.can_see_agent_commission(p_agent_id) THEN
    RAISE EXCEPTION 'You can only see your own commission.';
  END IF;

  RETURN QUERY
  WITH agent AS (
    SELECT s.id, s.name, s.petty_cash_account_id FROM public.sales_agents s WHERE s.id = p_agent_id
  ),
  inv AS (
    SELECT i.*, (i.paid_at AT TIME ZONE 'Asia/Manila')::date AS paid_day
    FROM public.invoices i, agent g
    WHERE i.status::text IN ('paid', 'completed')
      AND i.paid_at IS NOT NULL
      AND lower(btrim(COALESCE(i.sales_agent, ''))) = lower(btrim(g.name))
      AND (i.paid_at AT TIME ZONE 'Asia/Manila')::date >= v_from
      AND (i.paid_at AT TIME ZONE 'Asia/Manila')::date < v_to
  ),
  line AS (
    SELECT
      inv.id AS invoice_id, inv.invoice_number, inv.invoice_date, inv.paid_day,
      inv.customer_id, c.name AS customer, inv.payment_method, a.name AS payment_account,
      a.account_type AS account_type, a.id AS account_id,
      li.id AS line_id, li.item_id,
      COALESCE(v.name, li.item_name, it.name) AS item_name,
      NULLIF(btrim(it.category), '') AS category,
      li.quantity::numeric AS quantity, li.unit_price::numeric AS unit_price,
      CASE
        WHEN li.item_id IS NULL THEN NULL
        WHEN v.id IS NULL THEN it.dealer_price
        ELSE COALESCE(v.dealer_price,
               it.dealer_price * COALESCE(NULLIF(v.factor, 0), 1) / COALESCE(NULLIF(it.units_per_stock, 0), 1))
      END AS dp,
      cc.code AS category_code
    FROM inv
    JOIN public.invoice_items li ON li.invoice_id = inv.id
    LEFT JOIN public.items it ON it.id = li.item_id
    LEFT JOIN public.item_variations v ON v.id = li.variation_id
    LEFT JOIN public.customers c ON c.id = inv.customer_id
    LEFT JOIN public.cash_accounts a ON a.id = inv.payment_account_id
    LEFT JOIN public.commission_categories cc ON lower(btrim(cc.category)) = lower(btrim(it.category))
  ),
  coded AS (
    SELECT l.*,
      round(l.dp * 0.95, 2) AS dp2,
      CASE
        WHEN l.category_code IS NOT NULL THEN l.category_code
        WHEN l.dp IS NULL THEN NULL
        WHEN l.unit_price < l.dp * 0.95 THEN 'BD2'
        WHEN l.unit_price < l.dp THEN 'BD1'
        ELSE 'N'
      END AS code
    FROM line l
  )
  SELECT
    k.invoice_id, k.invoice_number, k.invoice_date, k.paid_day, k.customer_id, k.customer,
    k.payment_method, k.payment_account,
    k.line_id, k.item_id, k.item_name, k.category, k.quantity, k.unit_price,
    k.dp, k.dp2,
    k.code,
    r.rate,
    k.quantity * k.unit_price AS sales,
    COALESCE(k.quantity * k.unit_price * r.rate / 100, 0) AS commission,
    array_remove(ARRAY[
      CASE WHEN k.item_id IS NULL THEN 'not_inventory_item' END,
      CASE WHEN k.item_id IS NOT NULL AND k.code IS NULL THEN 'no_dp' END,
      CASE WHEN k.code IS NOT NULL AND r.rate IS NULL THEN 'no_rate' END,
      CASE WHEN k.account_id IS NULL
             AND COALESCE(k.payment_method, '') NOT IN ('Credit Card', 'Others', 'Other') THEN 'no_account' END,
      CASE WHEN k.account_type = 'petty_cash'
             AND (SELECT g.petty_cash_account_id FROM agent g) IS NOT NULL
             AND k.account_id <> (SELECT g.petty_cash_account_id FROM agent g) THEN 'other_petty_cash' END
    ], NULL) AS problems
  FROM coded k
  LEFT JOIN LATERAL (
    SELECT cr.rate FROM public.commission_rates cr
    WHERE cr.code = k.code AND cr.effective_from <= k.paid_day
    ORDER BY cr.effective_from DESC
    LIMIT 1
  ) r ON true
  ORDER BY k.paid_day, k.invoice_number, k.line_id;
END;
$$;

REVOKE ALL ON FUNCTION public.commission_lines(UUID, DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.commission_lines(UUID, DATE) TO authenticated;
