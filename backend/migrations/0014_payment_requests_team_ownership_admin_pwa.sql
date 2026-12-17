-- Balanced Life SQLite Migration 0014: Full parity with PostgreSQL bank transfers,
-- guest Online Access payment requests, optional MFA password confirmation,
-- team invitations, ownership transfer, admin push subscriptions & admin notifications.

ALTER TABLE admin_sessions ADD COLUMN last_password_confirmed_at TEXT;
UPDATE admin_sessions SET last_password_confirmed_at = COALESCE(last_password_confirmed_at, created_at);

ALTER TABLE digital_purchases ADD COLUMN payment_country TEXT NOT NULL DEFAULT 'NG';
UPDATE digital_purchases
SET payment_country = CASE
  WHEN currency = 'USD' THEN 'US'
  WHEN currency = 'GBP' THEN 'GB'
  ELSE 'NG'
END;

CREATE TABLE IF NOT EXISTS bank_accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_name TEXT NOT NULL,
  account_name TEXT NOT NULL,
  account_number TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  country TEXT NOT NULL DEFAULT 'NG',
  account_rail TEXT NOT NULL DEFAULT '',
  routing_number TEXT NOT NULL DEFAULT '',
  sort_code TEXT NOT NULL DEFAULT '',
  account_type TEXT NOT NULL DEFAULT '',
  iban TEXT NOT NULL DEFAULT '',
  swift_bic TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  replaces_bank_account_id INTEGER REFERENCES bank_accounts(id) ON DELETE SET NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 0,
  instructions TEXT NOT NULL DEFAULT '',
  updated_by_admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(currency, account_number, version)
);

CREATE INDEX IF NOT EXISTS idx_bank_accounts_country_enabled
  ON bank_accounts(country, enabled, is_default, id);

INSERT OR IGNORE INTO bank_accounts (
  bank_name, account_name, account_number, currency, country, account_rail,
  account_type, version, is_default, enabled, instructions, created_at, updated_at
) VALUES
  (
    'Access Bank',
    'Cossy Teens Consult Enterprises',
    '1996043204',
    'NGN',
    'NG',
    'ng_local',
    'Nigerian Local Bank Account',
    1,
    1,
    1,
    'Transfer the exact Naira amount and send your payment receipt on WhatsApp for verification.',
    '2026-12-10T00:00:00.000Z',
    '2026-12-10T00:00:00.000Z'
  ),
  (
    'Access Bank',
    'Cossy Teens Consult',
    '2002256283',
    'USD',
    'US',
    'domiciliary',
    'USD Domiciliary Account',
    1,
    1,
    1,
    'Transfer $5.00 (USD) to this Access Bank USD Domiciliary Account, then send your payment receipt on WhatsApp for verification.',
    '2026-12-10T00:00:00.000Z',
    '2026-12-10T00:00:00.000Z'
  ),
  (
    'Access Bank',
    'Cossy Teens Consult',
    '2002391667',
    'GBP',
    'GB',
    'domiciliary',
    'GBP Domiciliary Account',
    1,
    1,
    1,
    'Transfer £4.00 (GBP) to this Access Bank GBP Domiciliary Account, then send your payment receipt on WhatsApp for verification.',
    '2026-12-10T00:00:00.000Z',
    '2026-12-10T00:00:00.000Z'
  );

CREATE TABLE IF NOT EXISTS bank_transfer_payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_reference TEXT NOT NULL UNIQUE,
  order_kind TEXT NOT NULL DEFAULT 'digital_edition',
  payment_country TEXT NOT NULL DEFAULT 'NG',
  payment_channel TEXT NOT NULL DEFAULT 'checkout',
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  digital_purchase_id INTEGER REFERENCES digital_purchases(id) ON DELETE SET NULL,
  printed_order_id INTEGER REFERENCES printed_orders(id) ON DELETE SET NULL,
  bulk_order_id INTEGER REFERENCES bulk_orders(id) ON DELETE SET NULL,
  bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
  customer_name TEXT NOT NULL DEFAULT '',
  customer_email TEXT NOT NULL DEFAULT '',
  expected_amount_kobo INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  submitted_amount_kobo INTEGER,
  verified_amount_kobo INTEGER,
  status TEXT NOT NULL DEFAULT 'awaiting_transfer',
  sender_name TEXT NOT NULL DEFAULT '',
  sender_bank TEXT NOT NULL DEFAULT '',
  transaction_reference TEXT NOT NULL DEFAULT '',
  normalized_tx_ref TEXT NOT NULL DEFAULT '',
  confirmed_bank_tx_ref TEXT NOT NULL DEFAULT '',
  normalized_confirmed_bank_tx_ref TEXT NOT NULL DEFAULT '',
  transfer_date TEXT NOT NULL DEFAULT '',
  customer_note TEXT NOT NULL DEFAULT '',
  submitted_at TEXT,
  submission_count INTEGER NOT NULL DEFAULT 0,
  has_receipt INTEGER NOT NULL DEFAULT 0,
  receipt_file_name TEXT NOT NULL DEFAULT '',
  receipt_mime_type TEXT NOT NULL DEFAULT '',
  receipt_size_bytes INTEGER NOT NULL DEFAULT 0,
  receipt_sha256 TEXT NOT NULL DEFAULT '',
  receipt_uploaded_at TEXT,
  receipt_pruned_at TEXT,
  funds_received_confirmed INTEGER NOT NULL DEFAULT 0,
  verified_by_admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  verified_at TEXT,
  activated_at TEXT,
  receipt_number TEXT UNIQUE,
  overpayment_handling_note TEXT NOT NULL DEFAULT '',
  admin_notes TEXT NOT NULL DEFAULT '',
  clarification_message TEXT NOT NULL DEFAULT '',
  rejection_reason TEXT NOT NULL DEFAULT '',
  refunded_at TEXT,
  refund_reason TEXT NOT NULL DEFAULT '',
  refund_transfer_confirmed INTEGER NOT NULL DEFAULT 0,
  refund_reference TEXT NOT NULL DEFAULT '',
  status_token_hash TEXT NOT NULL DEFAULT '',
  idempotency_key_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_btp_guest_idempotency
  ON bank_transfer_payments(idempotency_key_hash)
  WHERE idempotency_key_hash <> '';

CREATE INDEX IF NOT EXISTS idx_btp_status_token_hash
  ON bank_transfer_payments(status_token_hash)
  WHERE status_token_hash <> '';

CREATE INDEX IF NOT EXISTS idx_btp_guest_email_status_created
  ON bank_transfer_payments(customer_email, status, created_at);

CREATE INDEX IF NOT EXISTS idx_btp_status_created
  ON bank_transfer_payments(status, created_at);

CREATE TABLE IF NOT EXISTS bank_transfer_receipts (
  payment_id INTEGER PRIMARY KEY REFERENCES bank_transfer_payments(id) ON DELETE CASCADE,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  content_base64 TEXT NOT NULL,
  uploaded_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_transfer_audit_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES bank_transfer_payments(id) ON DELETE CASCADE,
  actor_type TEXT NOT NULL DEFAULT 'system',
  actor_id INTEGER,
  actor_label TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  from_status TEXT NOT NULL DEFAULT '',
  to_status TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_account_audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id) ON DELETE CASCADE,
  admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  actor_email TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  previous_state TEXT NOT NULL DEFAULT '{}',
  next_state TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bank_transaction_allocations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_account_id INTEGER NOT NULL REFERENCES bank_accounts(id),
  normalized_bank_tx_ref TEXT NOT NULL,
  raw_bank_tx_ref TEXT NOT NULL,
  payment_id INTEGER NOT NULL UNIQUE REFERENCES bank_transfer_payments(id),
  verified_amount_kobo INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'allocated',
  allocated_by_admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  allocated_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(bank_account_id, normalized_bank_tx_ref)
);

CREATE TABLE IF NOT EXISTS digital_entitlement_periods (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  entitlement_id INTEGER NOT NULL REFERENCES digital_entitlements(id) ON DELETE CASCADE,
  purchase_id INTEGER REFERENCES digital_purchases(id) ON DELETE SET NULL,
  bank_transfer_payment_id INTEGER UNIQUE REFERENCES bank_transfer_payments(id) ON DELETE SET NULL,
  edition_year INTEGER NOT NULL DEFAULT 2027,
  period_starts_at TEXT NOT NULL,
  period_ends_at TEXT NOT NULL,
  duration_months INTEGER NOT NULL DEFAULT 12,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  revoke_reason TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS admin_invitations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  invited_by_admin_id INTEGER REFERENCES admin_users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_invitations_status_created
  ON admin_invitations(status, created_at);

CREATE TABLE IF NOT EXISTS admin_ownership_transfers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  from_owner_admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  to_admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  previous_owner_new_role TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  expires_at TEXT NOT NULL,
  accepted_at TEXT,
  cancelled_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_ownership_transfers_status
  ON admin_ownership_transfers(status, to_admin_id);

CREATE TABLE IF NOT EXISTS admin_push_subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE,
  p256dh_key TEXT NOT NULL,
  auth_key TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  device_label TEXT NOT NULL DEFAULT '',
  payment_alerts_enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  failure_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  last_success_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_push_subscriptions_admin_status
  ON admin_push_subscriptions(admin_id, status);

CREATE TABLE IF NOT EXISTS admin_notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  admin_id INTEGER REFERENCES admin_users(id) ON DELETE CASCADE,
  required_permission TEXT NOT NULL DEFAULT 'payments.read',
  category TEXT NOT NULL DEFAULT 'payment_request',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  action_url TEXT NOT NULL DEFAULT '/payments',
  entity_type TEXT NOT NULL DEFAULT 'bank_transfer_payment',
  entity_id TEXT NOT NULL DEFAULT '',
  read_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_notifications_created
  ON admin_notifications(created_at);
