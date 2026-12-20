-- Transactional Admin Push Outbox Marker & Missed-Event Recovery Support (SQLite)

ALTER TABLE bank_transfer_payments ADD COLUMN admin_push_enqueued_at TEXT;

UPDATE bank_transfer_payments
SET admin_push_enqueued_at = created_at
WHERE admin_push_enqueued_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_bank_transfer_payments_push_unprocessed
  ON bank_transfer_payments (admin_push_enqueued_at, payment_channel, status, created_at);
