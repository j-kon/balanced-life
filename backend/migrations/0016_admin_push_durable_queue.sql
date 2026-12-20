-- Durable Admin Payment Push Notification Queue, Retries, and Per-Device Alert Preferences (SQLite)

ALTER TABLE admin_push_subscriptions ADD COLUMN sound_enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE admin_push_subscriptions ADD COLUMN vibration_enabled INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS admin_push_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  dedupe_key TEXT NOT NULL UNIQUE,
  event_type TEXT NOT NULL DEFAULT 'payment_request',
  payment_id INTEGER REFERENCES bank_transfer_payments(id) ON DELETE SET NULL,
  payment_reference TEXT NOT NULL DEFAULT '',
  admin_id INTEGER NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
  subscription_id INTEGER NOT NULL REFERENCES admin_push_subscriptions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  action_url TEXT NOT NULL DEFAULT '/payments',
  tag TEXT NOT NULL,
  sound_enabled INTEGER NOT NULL DEFAULT 1,
  vibration_enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_attempt_at TEXT NOT NULL,
  locked_until TEXT,
  last_status_code INTEGER,
  last_error TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_admin_push_jobs_due
  ON admin_push_jobs (status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_admin_push_jobs_payment
  ON admin_push_jobs (payment_id);

CREATE INDEX IF NOT EXISTS idx_admin_push_jobs_admin_created
  ON admin_push_jobs (admin_id, created_at);
