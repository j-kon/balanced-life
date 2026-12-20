-- Transactional Admin Push Outbox Marker & Missed-Event Recovery Support
-- Non-destructive migration: backfills existing historical payments so recovery
-- never triggers notifications for old payments.

ALTER TABLE public.bank_transfer_payments
  ADD COLUMN IF NOT EXISTS admin_push_enqueued_at text;

UPDATE public.bank_transfer_payments
SET admin_push_enqueued_at = created_at
WHERE admin_push_enqueued_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_bank_transfer_payments_push_unprocessed
  ON public.bank_transfer_payments (created_at)
  WHERE admin_push_enqueued_at IS NULL
    AND payment_channel = 'online_access_guest'
    AND status IN ('submitted', 'manual_reconciliation');
