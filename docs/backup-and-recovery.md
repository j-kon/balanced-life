# Balanced Life — Backup & Disaster Recovery Runbook

## 1. Recovery Objectives
- **Recovery Point Objective (RPO)**: **24 hours** (daily encrypted logical PostgreSQL backups).
- **Recovery Time Objective (RTO)**: **4 hours** (automated isolated restore + integrity verification + secret/endpoint cutover).

---

## 2. Backup Scope & Security Rules

### Local Development (SQLite — Preserved)
- Local development continues to use `backend/scripts/backup-db.ts` (`npm run db:backup` and `npm run db:restore-verify`).

### Production PostgreSQL (`scripts/ops/pg-backup.sh`)
- Uses `pg_dump --format=custom --compress=9 --no-owner --strict-names` covering:
  - `public` schema (all 38 tables, data, constraints, indexes, sequences, functions, triggers, RLS policies, and grants).
  - `supabase_migrations` schema (when present, preserving migration history).
- **Mandatory Authenticated Encryption Before Storage**:
  - Every dump is encrypted via `scripts/ops/backup-crypto.mjs` using authenticated **AES-256-GCM** with `scrypt` KDF (`N=65536, r=8, p=1`), 32-byte random salt, 12-byte random IV, AAD-bound header, and 16-byte GCM auth tag. Any tampering or wrong passphrase fails decryption immediately without writing plaintext.
  - The temporary unencrypted `.dump` file is deleted immediately after encryption (and via `EXIT` trap on failure).
  - Scheduled backups enforce `REQUIRE_PERSISTENT_STORAGE=true`, refusing to report success unless the encrypted artifact is uploaded to persistent off-site storage and verified via remote byte-length (`head-object`).
- **Integrity Checksums & Sanitized Reports**:
  - Generates mandatory `<artifact>.dump.enc.sha256` sidecar and `<artifact>.report.json` containing byte counts, SHA-256 hashes, PostgreSQL version, remote verification status, and local/remote retention stats — **never** credentials, DSNs, journals, or customer PII.
- **Retention Policy**: **30 days** (`RETENTION_DAYS=30`), pruning both local and remote expired encrypted artifacts.
- **Git Safety**: `.gitignore` blocks `*.dump`, `*.dump.enc`, `*.sha256`, `*.key`, and `private/backups/**`. Never commit backups or passphrases to GitHub.

---

## 3. Off-Site Storage Evaluation (Free-Tier)

| Provider | Free Allowance | Egress | Privacy & Suitability | Status |
| --- | --- | --- | --- | --- |
| **Cloudflare R2** | 10 GB storage, 1M Class A / 10M Class B ops/mo | **\$0 egress** | Private S3-compatible bucket; ideal for 30 daily encrypted dumps (~5–50 MB total) | **Recommended** (opt-in via `BACKUP_UPLOAD_ENABLED=true`) |
| **Backblaze B2** | 10 GB storage | Limited free egress | Private S3-compatible bucket; strong alternative | Optional alternative |
| **GitHub Repository** | N/A | N/A | **PROHIBITED** for database dumps or customer data | Never use |

> **Approval Policy**: Off-site uploads remain disabled (`BACKUP_UPLOAD_ENABLED=false`) until the owner creates a private bucket and explicitly configures `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID`, and `R2_SECRET_ACCESS_KEY`.

---

## 4. Running an Encrypted Backup Manually

```bash
export DATABASE_URL="postgresql://..."            # Direct or session-pooler Postgres URI
export BACKUP_ENCRYPTION_PASSPHRASE="..."         # >= 24 chars from password manager
bash scripts/ops/pg-backup.sh
```

To enable daily automated backups via `.github/workflows/pg-backup.yml` (02:30 UTC):
1. Add GitHub Secrets: `PRODUCTION_DATABASE_URL`, `BACKUP_ENCRYPTION_PASSPHRASE` (and optionally R2 credentials).
2. Set GitHub Repository Variable: `ENABLE_AUTOMATED_PG_BACKUPS=true`.

---

## 5. Isolated Disaster Recovery Restoration (`scripts/ops/pg-restore-verify.sh`)

> **CRITICAL**: **NEVER** restore a test or DR backup into the live production database (`aoymshvnjqdpdyyisqxy`). The script enforces a hard guard and aborts if `TARGET_DATABASE_URL` matches production or lacks `--allow-restore-target`.

```bash
export TARGET_DATABASE_URL="postgresql://postgres:...@127.0.0.1:5432/balanced_restore"
export BACKUP_ENCRYPTION_PASSPHRASE="..."
bash scripts/ops/pg-restore-verify.sh private/backups/postgres/balanced-life-pg-YYYYMMDDTHHMMSSZ.dump.enc --allow-restore-target
```

### What the Restore Verification Script Guarantees
1. Verifies the `.sha256` checksum of the encrypted artifact before decryption.
2. Restores into the isolated target database via `pg_restore`.
3. **Neutralizes all external side effects** in the restored database:
   - Cancels queued/pending/processing `notification_jobs` and `email_queue` rows.
   - Cancels scheduled/sending `notification_campaigns` and pauses `email_campaigns`.
   - Deletes `push_subscriptions` so test environments can never send push notifications to real readers.
4. Validates:
   - At least **38 public tables** restored.
   - **RLS enabled** on 100% of public tables (`rlsEnabledTables === publicTables`).
   - **0 unvalidated foreign-key/check constraints**.
   - **Sequences synced** (`last_value >= MAX(id)`).
   - **0 `anon` / `authenticated` direct table grants**.

---

## 6. Separate Recovery of Application Secrets & Credentials

Database backups intentionally do **not** contain Edge Function or Cloudflare runtime secrets. Store these in an offline/hardware-backed password manager separate from backup storage:

1. **Supabase Edge Function Secrets** (`npx supabase secrets set ... --project-ref <new-ref>`):
   - `ADMIN_MFA_ENCRYPTION_KEY` (required to decrypt existing admin TOTP MFA secrets — **must match the original production key** or admins must re-enroll MFA)
   - `CLOUDFLARE_PROXY_SECRET` (shared with Cloudflare Pages Functions)
   - `APP_ORIGIN` (`https://devotional.cossyteens.com,https://balanced-life-reader.pages.dev`) and `ADMIN_ORIGIN` (`https://balanced-life-admin.pages.dev`)
   - `WEB_PUSH_VAPID_PUBLIC_KEY`, `WEB_PUSH_VAPID_PRIVATE_KEY`, `WEB_PUSH_SUBJECT` (must match original VAPID pair to keep existing browser push subscriptions valid)
   - Keep `bankTransferEnabled=false` and receiving bank accounts disabled in database settings until explicitly launched
2. **Supabase Vault & Scheduler (`pg_cron`)**:
   - Store `balanced_life_worker_secret` in Supabase Vault and re-apply `20261130070152_enable_notification_cron_and_vault_helper.sql` only in the live production project (never in staging/DR test targets).
3. **Cloudflare Pages Secrets**:
   - Set `CLOUDFLARE_PROXY_SECRET` on both `balanced-life-reader` and `balanced-life-admin` Pages projects.
