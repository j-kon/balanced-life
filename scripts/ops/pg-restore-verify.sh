#!/usr/bin/env bash
# Isolated PostgreSQL Disaster Recovery & Comprehensive Integrity Verification
#
# - Enforces strict production safety guards (blocks Supabase hosts/project ref)
# - Requires mandatory .sha256 integrity sidecar file and AES-256-GCM auth check
# - Restores into isolated PostgreSQL database
# - Neutralizes all external notification/email/push channels and ASSERTS 0 active
# - Dynamically verifies ALL public tables, ALL sequences, ALL foreign keys,
#   100% RLS enablement, and 0 anon/authenticated/PUBLIC table privilege leaks

set -euo pipefail

umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PRODUCTION_REF="aoymshvnjqdpdyyisqxy"

if [[ $# -lt 1 ]]; then
  echo "Usage: TARGET_DATABASE_URL=... BACKUP_ENCRYPTION_PASSPHRASE=... $0 <encrypted-backup.dump.enc> [--allow-restore-target]" >&2
  exit 1
fi

ENC_PATH="$1"
ALLOW_FLAG="${2:-}"

if [[ "$ALLOW_FLAG" != "--allow-restore-target" ]]; then
  echo "ERROR: Explicit --allow-restore-target flag is required to prevent accidental restores." >&2
  exit 1
fi

if [[ ! -f "$ENC_PATH" ]]; then
  echo "ERROR: Encrypted backup file not found: $ENC_PATH" >&2
  exit 1
fi

if [[ -z "${TARGET_DATABASE_URL:-}" ]]; then
  echo "ERROR: TARGET_DATABASE_URL is required." >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_PASSPHRASE is required." >&2
  exit 1
fi

# Hard safety guards: NEVER restore a test/DR backup into production or hosted Supabase.
if [[ "$TARGET_DATABASE_URL" == *"$PRODUCTION_REF"* || "$TARGET_DATABASE_URL" == *"supabase.co"* || "$TARGET_DATABASE_URL" == *"supabase.com"* ]]; then
  echo "ABORTED: Refusing to run isolated DR restore verification against hosted Supabase / production target." >&2
  exit 2
fi

if [[ -n "${PRODUCTION_DATABASE_URL:-}" && "$TARGET_DATABASE_URL" == "$PRODUCTION_DATABASE_URL" ]]; then
  echo "ABORTED: TARGET_DATABASE_URL matches PRODUCTION_DATABASE_URL." >&2
  exit 2
fi

for cmd in pg_restore psql node; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: Required tool '$cmd' is not installed." >&2
    exit 1
  fi
done

hash_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Mandatory SHA-256 integrity verification before decryption.
SHA_FILE="${ENC_PATH}.sha256"
if [[ ! -f "$SHA_FILE" ]]; then
  echo "ERROR: Mandatory SHA-256 checksum sidecar file missing: ${SHA_FILE}" >&2
  exit 1
fi

ACTUAL_SHA256="$(hash_file "$ENC_PATH")"
EXPECTED_SHA256="$(awk '{print $1}' "$SHA_FILE")"
if [[ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
  echo "ERROR: SHA-256 checksum mismatch for encrypted backup artifact!" >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/balanced-pg-restore-XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

DEC_DUMP="${WORK_DIR}/restored.dump"

# Authenticated AES-256-GCM decryption (aborts on any tampering or wrong passphrase).
node "${SCRIPT_DIR}/backup-crypto.mjs" decrypt "$ENC_PATH" "$DEC_DUMP"

pg_restore \
  --clean \
  --if-exists \
  --no-owner \
  --no-privileges \
  --dbname="$TARGET_DATABASE_URL" \
  "$DEC_DUMP" 2>"${WORK_DIR}/restore.stderr" || {
    echo "ERROR: pg_restore encountered errors:" >&2
    cat "${WORK_DIR}/restore.stderr" >&2
    exit 1
  }

rm -f "$DEC_DUMP"

# Neutralize external side effects so restored environments CANNOT dispatch real notifications or emails.
psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -q <<'SQL'
UPDATE public.admin_notification_campaigns
SET status = 'cancelled'
WHERE status IN ('scheduled', 'enqueueing', 'sending');

UPDATE public.email_queue
SET status = 'cancelled',
    last_error = 'Neutralized during isolated DR restore verification'
WHERE status IN ('queued', 'pending', 'processing');

UPDATE public.email_campaigns
SET status = 'paused'
WHERE status IN ('scheduled', 'sending', 'enqueueing');

DELETE FROM public.push_subscriptions;
SQL

# Verify neutralization is 100% effective (zero active push subscriptions, queued emails, or active campaigns).
ACTIVE_DISPATCH_RESIDUAL="$(psql "$TARGET_DATABASE_URL" -Atqc "
  SELECT
    (SELECT count(*) FROM public.push_subscriptions) +
    (SELECT count(*) FROM public.email_queue WHERE status IN ('queued', 'pending', 'processing')) +
    (SELECT count(*) FROM public.admin_notification_campaigns WHERE status IN ('scheduled', 'enqueueing', 'sending')) +
    (SELECT count(*) FROM public.email_campaigns WHERE status IN ('scheduled', 'sending', 'enqueueing'))
")"
if [[ "$ACTIVE_DISPATCH_RESIDUAL" -ne 0 ]]; then
  echo "ERROR: Restored environment still has ${ACTIVE_DISPATCH_RESIDUAL} active notification/email/push dispatch items." >&2
  exit 1
fi

# Comprehensive integrity verification across ALL public tables, sequences, FKs, RLS, and privileges.
TABLE_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
RLS_ENABLED_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND rowsecurity = true")"
INVALID_CONSTRAINTS="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND NOT convalidated")"
FK_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'f'")"

# Dynamically verify EVERY owned sequence in public is >= MAX(column).
SEQUENCES_CHECKED="$(psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -Atqc "
  DO \$\$
  DECLARE
    r RECORD;
    seq_val bigint;
    max_val bigint;
    checked int := 0;
  BEGIN
    FOR r IN
      SELECT
        s.relname AS seq_name,
        t.relname AS tbl_name,
        a.attname AS col_name
      FROM pg_class s
      JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
      JOIN pg_class t ON t.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
      JOIN pg_namespace n ON n.oid = s.relnamespace
      WHERE s.relkind = 'S' AND n.nspname = 'public'
    LOOP
      EXECUTE format('SELECT last_value FROM public.%I', r.seq_name) INTO seq_val;
      EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM public.%I', r.col_name, r.tbl_name) INTO max_val;
      IF max_val > 0 AND seq_val < max_val THEN
        RAISE EXCEPTION 'Sequence % is behind %.% (seq=% < max=%)', r.seq_name, r.tbl_name, r.col_name, seq_val, max_val;
      END IF;
      checked := checked + 1;
    END LOOP;
    PERFORM set_config('balanced.sequences_checked', checked::text, false);
  END \$\$;
  SELECT current_setting('balanced.sequences_checked');
")"

CLIENT_PRIV_LEAKS="$(psql "$TARGET_DATABASE_URL" -Atqc "
  SELECT count(*)
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND grantee IN ('anon', 'authenticated', 'PUBLIC')
")"

DEVOTIONALS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.devotionals")"
USERS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.users")"
ADMIN_USERS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.admin_users")"
THEMES_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.monthly_themes")"
PLANS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.subscription_plans")"

if [[ "$TABLE_COUNT" -lt 38 ]]; then
  echo "ERROR: Expected at least 38 public tables, found ${TABLE_COUNT}." >&2
  exit 1
fi
if [[ "$RLS_ENABLED_COUNT" -ne "$TABLE_COUNT" ]]; then
  echo "ERROR: RLS enabled on ${RLS_ENABLED_COUNT}/${TABLE_COUNT} public tables." >&2
  exit 1
fi
if [[ "$INVALID_CONSTRAINTS" -ne 0 ]]; then
  echo "ERROR: Found ${INVALID_CONSTRAINTS} unvalidated constraints." >&2
  exit 1
fi
if [[ "$CLIENT_PRIV_LEAKS" -ne 0 ]]; then
  echo "ERROR: Found ${CLIENT_PRIV_LEAKS} direct anon/authenticated/PUBLIC table grants." >&2
  exit 1
fi

cat <<EOF
{
  "ok": true,
  "mode": "postgres_isolated_restore_verify",
  "timestampUtc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "checksumVerified": true,
  "authenticatedDecryption": "aes-256-gcm",
  "encryptedSha256": "${ACTUAL_SHA256}",
  "externalSideEffectsNeutralized": true,
  "activeDispatchResidual": ${ACTIVE_DISPATCH_RESIDUAL},
  "integrity": {
    "publicTables": ${TABLE_COUNT},
    "rlsEnabledTables": ${RLS_ENABLED_COUNT},
    "foreignKeyConstraints": ${FK_COUNT},
    "unvalidatedConstraints": ${INVALID_CONSTRAINTS},
    "allSequencesVerifiedCount": ${SEQUENCES_CHECKED},
    "clientAndPublicPrivilegeLeaks": ${CLIENT_PRIV_LEAKS}
  },
  "counts": {
    "devotionals": ${DEVOTIONALS_COUNT},
    "users": ${USERS_COUNT},
    "adminUsers": ${ADMIN_USERS_COUNT},
    "monthlyThemes": ${THEMES_COUNT},
    "subscriptionPlans": ${PLANS_COUNT}
  }
}
EOF
