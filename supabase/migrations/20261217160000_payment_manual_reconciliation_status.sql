-- Allow separate 'manual_reconciliation' status for unverifiable historical payment claims.
-- Normal access activation strictly excludes 'manual_reconciliation'.
-- Safe, non-destructive, idempotent DDL migration (zero existing rows modified).

DO $$
DECLARE
  constraint_name text;
BEGIN
  SELECT con.conname INTO constraint_name
  FROM pg_constraint con
  JOIN pg_class rel ON rel.oid = con.conrelid
  JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
  WHERE nsp.nspname = 'public'
    AND rel.relname = 'bank_transfer_payments'
    AND con.contype = 'c'
    AND pg_get_constraintdef(con.oid) LIKE '%awaiting_transfer%'
    AND pg_get_constraintdef(con.oid) LIKE '%overpayment_review%'
  LIMIT 1;

  IF constraint_name IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.bank_transfer_payments DROP CONSTRAINT %I', constraint_name);
  END IF;
END $$;

ALTER TABLE public.bank_transfer_payments
  ADD CONSTRAINT bank_transfer_payments_status_check CHECK (
    status IN (
      'awaiting_transfer',
      'submitted',
      'under_verification',
      'clarification_requested',
      'manual_reconciliation',
      'verified',
      'access_activated',
      'partial_payment',
      'overpayment_review',
      'rejected',
      'refunded',
      'cancelled'
    )
  );
