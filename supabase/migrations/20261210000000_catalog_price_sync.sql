-- Website catalog prices from the price lists' Bottom and SRP.
--
-- Builds on 20261209000000_catalog_stock_sync.sql. Every item sent to the
-- catalog now also carries its Bottom and SRP price from the newest active
-- price list (of its brand) that has a Bottom column, such as your office
-- list or TP-Link. The catalog then shows Bottom as the price, with SRP
-- crossed out. Lists with no Bottom column (Hikvision's SDP lists) send no
-- price, so those products keep the prices typed in the catalog.
--
-- An item gets its prices from the price list product it is linked to in
-- the Price List tab, or else from the product whose model number is the
-- item's SKU.
--
-- Uploading a list, changing which lists are active, or changing a link
-- sends a full update to the catalog within about 5 minutes (a minute after
-- the last change, so a big upload goes as one update).

-- ---------------------------------------------------------------------------
-- The rows the catalog gets: [{sku, name, status, qty, bottom, srp}].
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
  -- The newest active list of each brand that has a Bottom price.
  lists AS (
    SELECT DISTINCT ON (lower(btrim(l.brand))) l.id, l.brand
    FROM public.price_lists l
    WHERE l.is_active AND 'bottom' = ANY (l.price_columns)
    ORDER BY lower(btrim(l.brand)), l.created_at DESC
  ),
  list_rows AS (
    SELECT lists.brand, p.model, p.model_key,
           (p.prices ->> 'bottom')::numeric AS bottom,
           CASE WHEN jsonb_typeof(p.prices -> 'srp') = 'number' AND (p.prices ->> 'srp')::numeric > 0
                THEN (p.prices ->> 'srp')::numeric END AS srp
    FROM public.price_list_items p
    JOIN lists ON lists.id = p.price_list_id
    WHERE jsonb_typeof(p.prices -> 'bottom') = 'number' AND (p.prices ->> 'bottom')::numeric > 0
  ),
  -- 1) The price list product the item is linked to in the Price List tab.
  by_link AS (
    SELECT DISTINCT ON (k.item_id) k.item_id, r.bottom, r.srp
    FROM public.price_item_links k
    JOIN list_rows r
      ON lower(btrim(r.brand)) = lower(btrim(k.brand)) AND lower(btrim(r.model)) = lower(btrim(k.product))
    WHERE p_item_ids IS NULL OR k.item_id = ANY (p_item_ids)
    ORDER BY k.item_id, r.bottom
  ),
  -- 2) Else the product whose model number is the item's SKU.
  by_model AS (
    SELECT DISTINCT ON (s.id) s.id AS item_id, r.bottom, r.srp
    FROM s
    JOIN list_rows r ON r.model_key = lower(regexp_replace(s.sku, '[^a-zA-Z0-9]', '', 'g'))
    WHERE COALESCE(s.sku, '') <> ''
    ORDER BY s.id, r.bottom
  ),
  rows AS (
    -- The item itself: whole units plus any part roll.
    SELECT s.sku, s.name, s.status,
           round(GREATEST(s.qty, 0) + GREATEST(s.open_rem, 0) / s.ups, 3) AS qty,
           COALESCE(bl.bottom, bm.bottom) AS bottom,
           CASE WHEN bl.item_id IS NOT NULL THEN bl.srp ELSE bm.srp END AS srp
    FROM s
    LEFT JOIN by_link bl ON bl.item_id = s.id
    LEFT JOIN by_model bm ON bm.item_id = s.id
    WHERE COALESCE(s.sku, '') <> ''
    UNION ALL
    -- Each variation: how many can be sold (e.g. 100 m cuts from 305 m rolls).
    SELECT COALESCE(NULLIF(btrim(v.sku), ''), s.sku || ' · ' || v.name),
           s.name || ' · ' || v.name,
           s.status,
           floor((GREATEST(s.qty, 0) * s.ups + GREATEST(s.open_rem, 0)) / v.factor),
           NULL::numeric, NULL::numeric
    FROM s
    JOIN public.item_variations v ON v.item_id = s.id
    WHERE COALESCE(s.sku, '') <> '' AND v.factor > 0
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
           'sku', sku, 'name', name, 'status', status, 'qty', qty, 'bottom', bottom, 'srp', srp)), '[]'::jsonb)
  FROM rows;
$$;
REVOKE EXECUTE ON FUNCTION public.catalog_stock_rows(UUID[]) FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Price list changes: note them, and send a full update a minute later.
-- ---------------------------------------------------------------------------
ALTER TABLE public.catalog_sync_config ADD COLUMN IF NOT EXISTS prices_changed_at TIMESTAMPTZ;
ALTER TABLE public.catalog_sync_config ADD COLUMN IF NOT EXISTS prices_sent_at TIMESTAMPTZ;

CREATE OR REPLACE FUNCTION public.catalog_sync_on_price_change()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  UPDATE public.catalog_sync_config SET prices_changed_at = now() WHERE id AND enabled;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING 'Catalog price sync skipped: %', SQLERRM;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS catalog_sync_price_lists ON public.price_lists;
CREATE TRIGGER catalog_sync_price_lists
  AFTER INSERT OR UPDATE OR DELETE ON public.price_lists
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_sync_on_price_change();

DROP TRIGGER IF EXISTS catalog_sync_price_list_items ON public.price_list_items;
CREATE TRIGGER catalog_sync_price_list_items
  AFTER INSERT OR UPDATE OR DELETE ON public.price_list_items
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_sync_on_price_change();

DROP TRIGGER IF EXISTS catalog_sync_price_item_links ON public.price_item_links;
CREATE TRIGGER catalog_sync_price_item_links
  AFTER INSERT OR UPDATE OR DELETE ON public.price_item_links
  FOR EACH STATEMENT EXECUTE FUNCTION public.catalog_sync_on_price_change();

-- Runs every 5 minutes: sends a full update if prices changed and the
-- changes stopped at least a minute ago.
CREATE OR REPLACE FUNCTION public.catalog_push_if_prices_changed()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c public.catalog_sync_config%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.catalog_sync_config WHERE id AND enabled;
  IF NOT FOUND OR c.prices_changed_at IS NULL
     OR c.prices_changed_at <= COALESCE(c.prices_sent_at, '-infinity')
     OR c.prices_changed_at > now() - interval '1 minute' THEN
    RETURN NULL;
  END IF;
  UPDATE public.catalog_sync_config SET prices_sent_at = now() WHERE id;
  RETURN public.catalog_push(NULL, true);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.catalog_push_if_prices_changed() FROM PUBLIC, anon, authenticated;

SELECT cron.schedule('catalog-price-sync', '*/5 * * * *', $$SELECT public.catalog_push_if_prices_changed()$$);

-- Send the prices now (if the sync is on).
SELECT public.catalog_push(NULL, true);
