-- Mark an Everon payment remitted without recording the money-out here.
--
-- Set when a remittance is recorded with no account picked: the money-out is
-- added by hand on the Bank page (category "Remittance to Everon"), which is
-- what lowers the amount owed. This only ticks the invoice off.

ALTER TABLE public.cash_transactions
  ADD COLUMN IF NOT EXISTS remitted_on date;
