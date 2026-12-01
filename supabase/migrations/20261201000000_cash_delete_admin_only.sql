-- Only admins delete cash transactions by hand.
--
-- Staff could delete any petty-cash line. Now a hand-entered line (any account)
-- is admin-only to delete. Staff keep the deletes the app does for them when
-- they undo a document: an invoice or receivable payment (any account), and a
-- petty-cash line posted by a payable, loan payment or overseas PO.

DROP POLICY IF EXISTS "Delete petty cash, document-posted, or admin any" ON public.cash_transactions;
DROP POLICY IF EXISTS "Delete document-posted, or admin any" ON public.cash_transactions;
CREATE POLICY "Delete document-posted, or admin any"
  ON public.cash_transactions FOR DELETE TO authenticated
  USING (
    public.has_role(auth.uid(), 'admin'::app_role)
    OR source_invoice_id IS NOT NULL
    OR source_manual_receivable_id IS NOT NULL
    OR (
      public.is_petty_cash_account(account_id)
      AND (
        payable_id IS NOT NULL
        OR loan_payment_id IS NOT NULL
        OR overseas_po_id IS NOT NULL
        OR overseas_po_payment_id IS NOT NULL
        OR source_owner_txn_id IS NOT NULL
      )
    )
  );
