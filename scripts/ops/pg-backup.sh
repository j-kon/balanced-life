#!/usr/bin/env bash
# Production PostgreSQL Encrypted Backup Script for The Balanced Life Devotional
#
# Creates a consistent logical dump (schema, data, constraints, RLS, permissions,
# and migration history when present), computes SHA-256 integrity checksums,
# encrypts with OpenSSL AES-256-CBC + PBKDF2 (600,000 iterations), prunes expired
# backups (30-day default retention), and emits a sanitized JSON report.
#
# Never prints database URLs, passphrases, or customer/journal data.

set -euo pipefail

umask 077

BACKUP_DIR="${BACKUP_DIR:-private/backups/postgres}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
BACKUP_PREFIX="${BACKUP_PREFIX:-balanced-life-pg}"
BACKUP_UPLOAD_ENABLED="${BACKUP_UPLOAD_ENABLED:-false}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is required." >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" || "${#BACKUP_ENCRYPTION_PASSPHRASE}" -lt 24 ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_PASSPHRASE must be set and at least 24 characters long." >&2
  exit 1
fi

for cmd in pg_dump psql openssl; do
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

mkdir -p "$BACKUP_DIR"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/balanced-pg-backup-XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

RAW_DUMP="${WORK_DIR}/${BACKUP_PREFIX}-${TIMESTAMP}.dump"
ENC_NAME="${BACKUP_PREFIX}-${TIMESTAMP}.dump.enc"
ENC_PATH="${BACKUP_DIR}/${ENC_NAME}"
SHA_PATH="${BACKUP_DIR}/${ENC_NAME}.sha256"
REPORT_PATH="${BACKUP_DIR}/${BACKUP_PREFIX}-${TIMESTAMP}.report.json"

# Detect optional supabase_migrations schema so migration history is preserved.
DUMP_SCHEMAS=("--schema=public")
HAS_MIGRATIONS_SCHEMA="$(psql "$DATABASE_URL" -Atqc "SELECT 1 FROM information_schema.schemata WHERE schema_name = 'supabase_migrations'" 2>/dev/null || true)"
if [[ "$HAS_MIGRATIONS_SCHEMA" == "1" ]]; then
  DUMP_SCHEMAS+=("--schema=supabase_migrations")
fi

PG_SERVER_VERSION="$(psql "$DATABASE_URL" -Atqc "SHOW server_version" 2>/dev/null | awk '{print $1}' || echo "unknown")"

# Create custom-format compressed dump preserving schema, data, RLS, sequences, and privileges.
pg_dump \
  --format=custom \
  --compress=9 \
  --no-owner \
  --strict-names \
  "${DUMP_SCHEMAS[@]}" \
  --file="$RAW_DUMP" \
  "$DATABASE_URL"

RAW_BYTES="$(wc -c < "$RAW_DUMP" | tr -d ' ')"
RAW_SHA256="$(hash_file "$RAW_DUMP")"

# Encrypt backup artifact before it ever leaves ephemeral scratch space.
openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt \
  -in "$RAW_DUMP" \
  -out "$ENC_PATH" \
  -pass env:BACKUP_ENCRYPTION_PASSPHRASE

chmod 600 "$ENC_PATH"
rm -f "$RAW_DUMP"

ENC_BYTES="$(wc -c < "$ENC_PATH" | tr -d ' ')"
ENC_SHA256="$(hash_file "$ENC_PATH")"
printf '%s  %s\n' "$ENC_SHA256" "$ENC_NAME" > "$SHA_PATH"
chmod 600 "$SHA_PATH"

# Optional off-site upload (disabled by default; requires explicit operator opt-in).
UPLOAD_STATUS="skipped_local_only"
if [[ "$BACKUP_UPLOAD_ENABLED" == "true" ]]; then
  if [[ -z "${R2_BUCKET:-}" || -z "${R2_ENDPOINT:-}" ]]; then
    echo "ERROR: BACKUP_UPLOAD_ENABLED=true requires R2_BUCKET and R2_ENDPOINT." >&2
    exit 1
  fi
  if ! command -v aws >/dev/null 2>&1; then
    echo "ERROR: AWS CLI (S3-compatible) is required for R2 upload." >&2
    exit 1
  fi
  aws s3 cp "$ENC_PATH" "s3://${R2_BUCKET}/backups/postgres/${ENC_NAME}" \
    --endpoint-url "$R2_ENDPOINT" \
    --only-show-errors
  aws s3 cp "$SHA_PATH" "s3://${R2_BUCKET}/backups/postgres/${ENC_NAME}.sha256" \
    --endpoint-url "$R2_ENDPOINT" \
    --only-show-errors
  UPLOAD_STATUS="uploaded_encrypted_r2"
fi

# Enforce 30-day retention policy on local encrypted backups and reports.
PRUNED_COUNT=0
if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && [[ "$RETENTION_DAYS" -gt 0 ]]; then
  while IFS= read -r expired_file; do
    [[ -n "$expired_file" ]] || continue
    rm -f "$expired_file"
    PRUNED_COUNT=$((PRUNED_COUNT + 1))
  done < <(find "$BACKUP_DIR" -maxdepth 1 -type f \( -name "${BACKUP_PREFIX}-*.dump.enc" -o -name "${BACKUP_PREFIX}-*.sha256" -o -name "${BACKUP_PREFIX}-*.report.json" \) -mtime "+${RETENTION_DAYS}" 2>/dev/null || true)
fi

cat > "$REPORT_PATH" <<EOF
{
  "ok": true,
  "mode": "postgres_encrypted_backup",
  "timestampUtc": "${TIMESTAMP}",
  "postgresServerVersion": "${PG_SERVER_VERSION}",
  "schemas": ["public"$( [[ "$HAS_MIGRATIONS_SCHEMA" == "1" ]] && echo ', "supabase_migrations"' )],
  "encryption": {
    "cipher": "aes-256-cbc",
    "kdf": "pbkdf2",
    "iterations": 600000
  },
  "artifact": {
    "filename": "${ENC_NAME}",
    "encryptedBytes": ${ENC_BYTES},
    "rawDumpBytes": ${RAW_BYTES},
    "encryptedSha256": "${ENC_SHA256}",
    "rawDumpSha256": "${RAW_SHA256}"
  },
  "retentionDays": ${RETENTION_DAYS},
  "prunedExpiredFiles": ${PRUNED_COUNT},
  "offsiteUploadStatus": "${UPLOAD_STATUS}"
}
EOF
chmod 600 "$REPORT_PATH"

cat "$REPORT_PATH"
