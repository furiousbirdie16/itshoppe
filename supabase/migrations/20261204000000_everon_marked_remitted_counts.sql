-- Everon payments marked remitted with no account count as remitted.
--
-- Before, "no account" only ticked the invoice off; what was owed went down
-- only when a Bank line with the category "Remittance to Everon" was added.
-- Now the marked payments lower what is owed by themselves.
--
--   owed = starting balance + Everon payments in
--          − remittances to Everon out − payments marked remitted (no account)

CREATE OR REPLACE FUNCTION public.sync_everon_payable()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_opening numeric := 0;
  v_in      numeric := 0;
  v_out     numeric := 0;
  v_owed    numeric;
  v_status  text;
BEGIN
  SELECT coalesce((s.value ->> 'amount')::numeric, 0) INTO v_opening
    FROM public.app_settings s WHERE s.key = 'everon_opening_owed';
  v_opening := coalesce(v_opening, 0);

  SELECT
    coalesce(sum(t.amount) FILTER (WHERE t.direction = 'in'  AND lower(btrim(t.category)) = 'everon payment'), 0),
    coalesce(sum(t.amount) FILTER (WHERE t.direction = 'out' AND lower(btrim(t.category)) = 'remittance to everon'), 0)
    + coalesce(sum(t.amount) FILTER (
        WHERE t.direction = 'in' AND lower(btrim(t.category)) = 'everon payment'
          AND t.remitted_on IS NOT NULL AND t.remitted_by IS NULL), 0)
  INTO v_in, v_out
  FROM public.cash_transactions t
  WHERE lower(btrim(t.category)) IN ('everon payment', 'remittance to everon');

  v_owed := round(v_opening + v_in, 2);
  v_out  := round(v_out, 2);
  v_status := CASE
    WHEN v_owed - v_out <= 0.004 THEN 'paid'
    WHEN v_out > 0 THEN 'partial'
    ELSE 'unpaid'
  END;

  INSERT INTO public.payables AS p
    (system_key, payee, category, amount, amount_paid, status, notes)
  VALUES
    ('everon', 'Everon', 'Everon', v_owed, v_out, v_status,
     'Kept automatically from the Everon page: payments in less remittances sent.')
  ON CONFLICT (system_key) WHERE system_key IS NOT NULL DO UPDATE
    SET amount      = EXCLUDED.amount,
        amount_paid = EXCLUDED.amount_paid,
        status      = EXCLUDED.status,
        updated_at  = now();
END;
$$;
REVOKE ALL ON FUNCTION public.sync_everon_payable() FROM PUBLIC, anon, authenticated;

-- Count the payments already marked.
SELECT public.sync_everon_payable();
