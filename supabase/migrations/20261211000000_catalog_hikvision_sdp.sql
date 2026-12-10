-- Website prices for Hikvision products from the Hikvision price list (SDP).
--
-- Builds on 20261210000000_catalog_price_sync.sql. The catalog gets the
-- active Hikvision price list (model and SDP only) and prices its Hikvision
-- products itself: cameras SDP + ₱300, DVRs and NVRs SDP + ₱1,000. No
-- inventory items are needed. The list is sent whenever price lists change
-- (within about 5 minutes, like the other prices), every night at 3:12 AM
-- Manila time, and once now.

-- The active Hikvision lists' models; where a model is on two, the newest list.
CREATE OR REPLACE FUNCTION public.catalog_sdp_rows()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH lists AS (
    SELECT id, created_at FROM public.price_lists WHERE is_active AND brand ILIKE '%hik%'
  ),
  r AS (
    SELECT DISTINCT ON (p.model_key) btrim(p.model) AS model, p.sdp
    FROM public.price_list_items p
    JOIN lists l ON l.id = p.price_list_id
    WHERE p.sdp > 0 AND btrim(p.model) <> ''
    ORDER BY p.model_key, l.created_at DESC
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object('model', model, 'sdp', sdp)), '[]'::jsonb) FROM r;
$$;

CREATE OR REPLACE FUNCTION public.catalog_push_sdp()
RETURNS BIGINT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  c public.catalog_sync_config%ROWTYPE;
BEGIN
  SELECT * INTO c FROM public.catalog_sync_config WHERE id AND enabled;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN net.http_post(
    url := rtrim(c.catalog_url, '/') || '/rest/v1/rpc/erp_sdp_push',
    body := jsonb_build_object('p_secret', c.secret, 'p_rows', public.catalog_sdp_rows()),
    headers := jsonb_build_object('Content-Type', 'application/json', 'apikey', c.catalog_key),
    timeout_milliseconds := 30000
  );
END;
$$;

-- Price list changes now also send the Hikvision list.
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
  PERFORM public.catalog_push_sdp();
  RETURN public.catalog_push(NULL, true);
END;
$$;

REVOKE EXECUTE ON FUNCTION public.catalog_sdp_rows() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.catalog_push_sdp() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.catalog_push_if_prices_changed() FROM PUBLIC, anon, authenticated;

-- Every night at 19:12 UTC = 3:12 AM Manila.
SELECT cron.schedule('catalog-sdp-full-sync', '12 19 * * *', $$SELECT public.catalog_push_sdp()$$);

-- Send the Hikvision list now (if the sync is on).
SELECT public.catalog_push_sdp();
