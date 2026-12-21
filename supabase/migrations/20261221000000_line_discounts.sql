-- A discount on each quotation and invoice line, typed as a percent ("10%")
-- or pesos off each unit ("50").
--
-- unit_price stays the price actually charged, after the discount, so every
-- total, profit and commission figure that reads it is unchanged. These two
-- columns only keep how the line was entered: the price before the discount
-- and the discount as typed. Both are empty on a line with no discount.
ALTER TABLE public.quotation_items
  ADD COLUMN IF NOT EXISTS list_price NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS discount TEXT;

ALTER TABLE public.invoice_items
  ADD COLUMN IF NOT EXISTS list_price NUMERIC(12,2),
  ADD COLUMN IF NOT EXISTS discount TEXT;
