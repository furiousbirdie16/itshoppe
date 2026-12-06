-- Items the Reorder List used to hide: out of stock (all branches together),
-- no minimum stock set, nothing on an open PO, and not archived, discontinued
-- or inactive. Read-only: run it in the Supabase SQL editor.
--
-- sold_90d is sales in the last 90 days (invoices that are not draft,
-- cancelled or reserved, plus completed online orders). It counts lines as
-- sold, not pack or cut sizes, so treat it as a rough guide.
--   sold_90d = 0  -> was hidden; now listed under Watch
--   sold_90d > 0  -> usually already under Order now; hidden only if every
--                    sale fell on a day the item was short of stock

with stock as (
  select item_id, sum(quantity) as qty
  from item_branch_stock
  group by item_id
),
on_order as (
  select poi.item_id, sum(poi.quantity - coalesce(poi.received_quantity, 0)) as qty
  from purchase_order_items poi
  join purchase_orders po on po.id = poi.po_id
  where po.status <> 'received'
  group by poi.item_id
  union all
  select opi.item_id, sum(opi.quantity - coalesce(opi.received_quantity, 0))
  from overseas_purchase_order_items opi
  join overseas_purchase_orders opo on opo.id = opi.po_id
  where opo.status <> 'received'
  group by opi.item_id
),
on_order_total as (
  select item_id, sum(greatest(qty, 0)) as qty from on_order group by item_id
),
sold as (
  select ii.item_id, sum(ii.quantity) as qty
  from invoice_items ii
  join invoices i on i.id = ii.invoice_id
  where i.invoice_date >= current_date - 90
    and i.status not in ('draft', 'cancelled', 'reserved')
  group by ii.item_id
  union all
  select item_id, sum(quantity)
  from online_sales
  where order_date >= current_date - 90 and status = 'completed'
  group by item_id
),
sold_total as (
  select item_id, sum(qty) as qty from sold group by item_id
)
select
  it.sku,
  it.name,
  it.source,
  coalesce(s.qty, 0)  as stock,
  coalesce(st.qty, 0) as sold_90d
from items it
left join stock s           on s.item_id = it.id
left join on_order_total oo on oo.item_id = it.id
left join sold_total st     on st.item_id = it.id
where coalesce(it.status, 'active') not in ('archived', 'discontinued', 'inactive')
  and coalesce(it.low_stock_threshold, 0) = 0
  and coalesce(s.qty, 0) <= 0
  and coalesce(oo.qty, 0) <= 0
order by sold_90d desc, it.name;
