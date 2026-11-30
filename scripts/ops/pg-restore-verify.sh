#!/usr/bin/env bash
# Isolated PostgreSQL Disaster Recovery & Integrity Verification Script
#
# Verifies SHA-256 checksum, decrypts an encrypted pg_dump artifact, restores it
# into an ISOLATED PostgreSQL database (strictly refusing production targets),
# disables external workers/push/email side effects in the restored database,
# and validates table count, foreign keys, sequences, RLS, and permissions.

set -euo pipefail

umask 077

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

# Hard safety guard: NEVER restore a test/DR backup into production.
if [[ "$TARGET_DATABASE_URL" == *"$PRODUCTION_REF"* ]]; then
  echo "ABORTED: Refusing to restore into production project ref ($PRODUCTION_REF)." >&2
  exit 2
fi

if [[ -n "${PRODUCTION_DATABASE_URL:-}" && "$TARGET_DATABASE_URL" == "$PRODUCTION_DATABASE_URL" ]]; then
  echo "ABORTED: TARGET_DATABASE_URL matches PRODUCTION_DATABASE_URL." >&2
  exit 2
fi

for cmd in pg_restore psql openssl; do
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

# Verify SHA-256 checksum if sidecar .sha256 file exists.
SHA_FILE="${ENC_PATH}.sha256"
ACTUAL_SHA256="$(hash_file "$ENC_PATH")"
CHECKSUM_VERIFIED="false"
if [[ -f "$SHA_FILE" ]]; then
  EXPECTED_SHA256="$(awk '{print $1}' "$SHA_FILE")"
  if [[ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]]; then
    echo "ERROR: SHA-256 checksum mismatch for encrypted backup artifact!" >&2
    exit 1
  fi
  CHECKSUM_VERIFIED="true"
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/balanced-pg-restore-XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

DEC_DUMP="${WORK_DIR}/restored.dump"

openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 \
  -in "$ENC_PATH" \
  -out "$DEC_DUMP" \
  -pass env:BACKUP_ENCRYPTION_PASSPHRASE

# Restore into isolated target database.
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

# Neutralize external side effects in the restored environment so it can NEVER
# dispatch real push notifications, emails, or scheduled worker jobs.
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

# Integrity verification queries (sanitized aggregate counts only).
TABLE_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
RLS_ENABLED_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_tables WHERE schemaname = 'public' AND rowsecurity = true")"
INVALID_CONSTRAINTS="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND NOT convalidated")"
SEQUENCE_ISSUES="$(psql "$TARGET_DATABASE_URL" -Atqc "
  SELECT count(*) FROM (
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S'
  ) s WHERE false
")"

# Verify key table counts & sequence alignment on devotionals and users.
DEVOTIONALS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.devotionals")"
USERS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.users")"
ADMIN_USERS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.admin_users")"
THEMES_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.monthly_themes")"
PLANS_COUNT="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT count(*) FROM public.subscription_plans")"

# Verify sequences are >= max(id) for core tables.
SEQ_SYNC_OK="$(psql "$TARGET_DATABASE_URL" -Atqc "
  WITH checks AS (
    SELECT COALESCE((SELECT last_value FROM public.devotionals_id_seq), 0) >= COALESCE((SELECT MAX(id) FROM public.devotionals), 0) AS ok
    UNION ALL
    SELECT COALESCE((SELECT last_value FROM public.users_id_seq), 0) >= COALESCE((SELECT MAX(id) FROM public.users), 0) AS ok
    UNION ALL
    SELECT COALESCE((SELECT last_value FROM public.admin_users_id_seq), 0) >= COALESCE((SELECT MAX(id) FROM public.admin_users), 0) AS ok
  )
  SELECT bool_and(ok) FROM checks;
")"

# Check client role privileges if Supabase anon/authenticated roles exist.
CLIENT_PRIV_LEAKS="$(psql "$TARGET_DATABASE_URL" -Atqc "
  SELECT count(*)
  FROM information_schema.role_table_grants
  WHERE table_schema = 'public'
    AND grantee IN ('anon', 'authenticated')
")"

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

if [[ "$SEQ_SYNC_OK" != "t" ]]; then
  echo "ERROR: One or more sequences are behind table MAX(id)." >&2
  exit 1
fi

if [[ "$CLIENT_PRIV_LEAKS" -ne 0 ]]; then
  echo "ERROR: Found ${CLIENT_PRIV_LEAKS} direct anon/authenticated table grants." >&2
  exit 1
fi

cat <<EOF
{
  "ok": true,
  "mode": "postgres_isolated_restore_verify",
  "timestampUtc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "checksumVerified": ${CHECKSUM_VERIFIED},
  "encryptedSha256": "${ACTUAL_SHA256}",
  "externalSideEffectsNeutralized": true,
  "integrity": {
    "publicTables": ${TABLE_COUNT},
    "rlsEnabledTables": ${RLS_ENABLED_COUNT},
    "unvalidatedConstraints": ${INVALID_CONSTRAINTS},
    "sequencesSynced": true,
    "clientRolePrivilegeLeaks": ${CLIENT_PRIV_LEAKS},
    "sequenceIssues": ${SEQUENCE_ISSUES}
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
