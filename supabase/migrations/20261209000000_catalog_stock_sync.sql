-- Website catalog follows the Manila store's stock.
--
-- Whenever stock changes at the chosen branch (Manila), the item's new
-- quantity is sent to the catalog website (itshoppeph.com), which marks the
-- product Sold out at 0 and In stock again when it is restocked. A full copy
-- is also sent once a day, at 3:07 AM Manila time, in case an update was missed.
--
-- The quantity is the branch's quantity (warehouse + store). Reserved orders
-- have already been taken out of it, so reserved stock does not count. A part
-- roll counts as a fraction of a roll, so a roll with 40 m left is not sold
-- out. Variations (packs, cuts) are sent as their own SKUs: how many can be
-- sold from the parent's stock.
--
-- Nothing is sent until the sync is switched on with catalog_sync_setup(),
-- run once in the SQL Editor with the secret from the catalog:
--   select public.catalog_sync_setup('<sync secret>');
-- A problem with the sync never blocks a sale or a stock change here.

CREATE EXTENSION IF NOT EXISTS pg_net;
CREATE EXTENSION IF NOT EXISTS pg_cron;

-- ---------------------------------------------------------------------------
-- Settings: one row, unreadable through the app's API.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.catalog_sync_config (
  id BOOLEAN PRIMARY KEY DEFAULT true CHECK (id),
  catalog_url TEXT NOT NULL,
  catalog_key TEXT NOT NULL,   -- the catalog's public (publishable) key
  secret TEXT NOT NULL,        -- shared secret from the catalog's setup script
  branch_id UUID NOT NULL REFERENCES public.branches(id),
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.catalog_sync_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.catalog_sync_config FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- The rows the catalog gets: [{sku, name, status, qty}], for some items or all.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.catalog_stock_rows(p_item_ids UUID[] DEFAULT NULL)
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH cfg AS (
    SELECT branch_id FROM public.catalog_sync_config WHERE id
  ),
  s AS (
    SELECT i.id, btrim(i.sku) AS sku, i.name, i.status::text AS status,
           COALESCE(b.quantity, 0)::numeric AS qty,
           COALESCE(b.open_roll_remaining, 0)::numeric AS open_rem,
           CASE WHEN COALESCE(b.units_per_stock, 0) > 0 THEN b.units_per_stock ELSE 1 END::numeric AS ups
    FROM public.items i
    LEFT JOIN public.item_branch_stock b
      ON b.item_id = i.id AND b.branch_id = (SELECT branch_id FROM cfg)
    WHERE p_item_ids IS NULL OR i.id = ANY (p_item_ids)
  ),
  rows AS (
    -- The item itself: whole units plus any part roll.
    SELECT s.sku, s.name, s.status,
           round(GREATEST(s.qty, 0) + GREATEST(s.open_rem, 0) / s.ups, 3) AS qty
    FROM s
    WHERE COALESCE(s.sku, '') <> ''
    UNION ALL
    -- Each variation: how many can be sold (e.g. 100 m cuts from 305 m rolls).
    SELECT COALESCE(NULLIF(btrim(v.sku), ''), s.sku || ' · ' || v.name),
           s.name || ' · ' || v.name,
           s.status,
           floor((GREATEST(s.qty, 0) * s.ups + GREATEST(s.open_rem, 0)) / v.factor)
    FROM s
    JOIN public.item_variations v ON v.item_id = s.id
    WHERE COALESCE(s.sku, '') <> '' AND v.factor > 0
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('sku', sku, 'name', name, 'status', status, 'qty', qty)), '[]'::jsonb)
  FROM rows;
$$;

-- ---------------------------------------------------------------------------
-- Send rows to the catalog (in the background; this never waits for it).
-- Returns the request id, or NULL when the sync is not switched on.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.catalog_push(p_item_ids UUID[] DEFAULT NULL, p_full BOOLEAN DEFAULT false)
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c public.catalog_sync_config%ROWTYPE;
  v_rows JSONB;
BEGIN
  SELECT * INTO c FROM public.catalog_sync_config WHERE id AND enabled;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF NOT p_full AND (p_item_ids IS NULL OR cardinality(p_item_ids) = 0) THEN RETURN NULL; END IF;

  v_rows := public.catalog_stock_rows(CASE WHEN p_full THEN NULL ELSE p_item_ids END);
  IF NOT p_full AND v_rows = '[]'::jsonb THEN RETURN NULL; END IF;

  RETURN net.http_post(
    url := rtrim(c.catalog_url, '/') || '/rest/v1/rpc/erp_stock_push',
    body := jsonb_build_object('p_secret', c.secret, 'p_rows', v_rows, 'p_full', p_full),
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c.catalog_key),
    timeout_milliseconds := 30000
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- Triggers: stock changes at the chosen branch, and item renames.
-- One request per statement, so receiving a 50-line PO sends one update.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.catalog_sync_on_stock_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_branch UUID;
  v_ids UUID[];
BEGIN
  SELECT branch_id INTO v_branch FROM public.catalog_sync_config WHERE id AND enabled;
  IF v_branch IS NULL THEN RETURN NULL; END IF;

  IF TG_OP = 'UPDATE' THEN
    SELECT array_agg(DISTINCT n.item_id) INTO v_ids
    FROM catalog_new_rows n
    JOIN catalog_old_rows o ON o.id = n.id
    WHERE n.branch_id = v_branch
      AND (n.quantity, n.open_roll_remaining, n.units_per_stock)
          IS DISTINCT FROM (o.quantity, o.open_roll_remaining, o.units_per_stock);
  ELSE
    SELECT array_agg(DISTINCT n.item_id) INTO v_ids
    FROM catalog_new_rows n
    WHERE n.branch_id = v_branch;
  END IF;

  PERFORM public.catalog_push(v_ids, false);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Catalog stock sync skipped: %', SQLERRM;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS catalog_sync_stock_update ON public.item_branch_stock;
CREATE TRIGGER catalog_sync_stock_update
  AFTER UPDATE ON public.item_branch_stock
  REFERENCING OLD TABLE AS catalog_old_rows NEW TABLE AS catalog_new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_sync_on_stock_change();

DROP TRIGGER IF EXISTS catalog_sync_stock_insert ON public.item_branch_stock;
CREATE TRIGGER catalog_sync_stock_insert
  AFTER INSERT ON public.item_branch_stock
  REFERENCING NEW TABLE AS catalog_new_rows
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_sync_on_stock_change();

CREATE OR REPLACE FUNCTION public.catalog_sync_on_item_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_ids UUID[];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.catalog_sync_config WHERE id AND enabled) THEN RETURN NULL; END IF;
  SELECT array_agg(n.id) INTO v_ids
  FROM catalog_new_items n
  JOIN catalog_old_items o ON o.id = n.id
  WHERE (n.sku, n.name, n.status) IS DISTINCT FROM (o.sku, o.name, o.status);
  PERFORM public.catalog_push(v_ids, false);
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Catalog stock sync skipped: %', SQLERRM;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS catalog_sync_item_update ON public.items;
CREATE TRIGGER catalog_sync_item_update
  AFTER UPDATE ON public.items
  REFERENCING OLD TABLE AS catalog_old_items NEW TABLE AS catalog_new_items
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_sync_on_item_change();

-- ---------------------------------------------------------------------------
-- Switch it on (run once in the SQL Editor). Picks the Manila / Main branch
-- unless you name one, saves the settings and sends the first full copy.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.catalog_sync_setup(
  p_secret TEXT,
  p_branch TEXT DEFAULT NULL,   -- branch code or name; blank = the Manila / Main branch
  p_catalog_url TEXT DEFAULT 'https://wngpftpdyswdnqjkbuaf.supabase.co',
  p_catalog_key TEXT DEFAULT 'sb_publishable_n3DH4a_4P52SDBZLO3qnHA_Wlyuv6DH'
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_branch public.branches%ROWTYPE;
  v_matches INT;
  v_request BIGINT;
BEGIN
  IF COALESCE(btrim(p_secret), '') = '' OR p_secret LIKE '%<%' THEN
    RAISE EXCEPTION 'Paste the sync secret from the catalog''s setup script.';
  END IF;

  SELECT count(*) INTO v_matches FROM public.branches b
  WHERE CASE WHEN p_branch IS NULL
             THEN b.is_active AND (b.branch_name ILIKE '%manila%' OR b.branch_code ILIKE 'MAIN' OR b.branch_name ILIKE 'main')
             ELSE b.branch_code ILIKE p_branch OR b.branch_name ILIKE p_branch END;
  IF v_matches <> 1 THEN
    RAISE EXCEPTION 'Found % branches for "%". Name the branch: select public.catalog_sync_setup(''<secret>'', ''<branch code>''). Branches: %',
      v_matches, COALESCE(p_branch, 'Manila / Main'),
      (SELECT string_agg(branch_code || ' = ' || branch_name, ', ' ORDER BY branch_name) FROM public.branches);
  END IF;
  SELECT * INTO v_branch FROM public.branches b
  WHERE CASE WHEN p_branch IS NULL
             THEN b.is_active AND (b.branch_name ILIKE '%manila%' OR b.branch_code ILIKE 'MAIN' OR b.branch_name ILIKE 'main')
             ELSE b.branch_code ILIKE p_branch OR b.branch_name ILIKE p_branch END;

  INSERT INTO public.catalog_sync_config (id, catalog_url, catalog_key, secret, branch_id, enabled, updated_at)
  VALUES (true, p_catalog_url, p_catalog_key, btrim(p_secret), v_branch.id, true, now())
  ON CONFLICT (id) DO UPDATE
    SET catalog_url = EXCLUDED.catalog_url, catalog_key = EXCLUDED.catalog_key, secret = EXCLUDED.secret,
        branch_id = EXCLUDED.branch_id, enabled = true, updated_at = now();

  v_request := public.catalog_push(NULL, true);
  RETURN format('Catalog sync is on for %s (%s). First full copy sent (request %s). Check it in a minute with: select * from public.catalog_sync_last_result();',
                v_branch.branch_name, v_branch.branch_code, v_request);
END;
$$;

-- Did the catalog accept the last updates? (status 200 = yes)
CREATE OR REPLACE FUNCTION public.catalog_sync_last_result(p_limit INT DEFAULT 5)
RETURNS TABLE (sent_at TIMESTAMPTZ, status_code INT, reply TEXT)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT r.created, r.status_code, COALESCE(left(r.content, 300), r.error_msg)
  FROM net._http_response r
  ORDER BY r.created DESC
  LIMIT p_limit;
$$;

REVOKE EXECUTE ON FUNCTION public.catalog_stock_rows(UUID[]) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.catalog_push(UUID[], BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.catalog_sync_setup(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.catalog_sync_last_result(INT) FROM PUBLIC, anon, authenticated;

-- Daily full copy at 19:07 UTC = 3:07 AM Manila.
SELECT cron.schedule('catalog-stock-full-sync', '7 19 * * *', $$SELECT public.catalog_push(NULL, true)$$);
