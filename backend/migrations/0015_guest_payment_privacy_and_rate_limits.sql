-- Balanced Life SQLite Migration 0015: Parity for guest payment status email recovery & abuse rate limits

CREATE TABLE IF NOT EXISTS bank_transfer_rate_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_key TEXT NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_btp_rate_actor
  ON bank_transfer_rate_events(actor_key, created_at);

CREATE INDEX IF NOT EXISTS idx_btp_rate_ip
  ON bank_transfer_rate_events(ip_hash, created_at);

CREATE TABLE IF NOT EXISTS guest_payment_status_recoveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  payment_id INTEGER NOT NULL REFERENCES bank_transfer_payments(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  status TEXT NOT NULL DEFAULT 'active',
  ip_hash TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_guest_pay_status_rec_email_status
  ON guest_payment_status_recoveries(email, status, created_at);
