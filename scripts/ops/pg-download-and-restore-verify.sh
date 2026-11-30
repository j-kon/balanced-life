#!/usr/bin/env bash
# Downloads the latest encrypted PostgreSQL backup + .sha256 sidecar from private
# Cloudflare R2 storage and runs full isolated restore & integrity verification.

set -euo pipefail

umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

for var in R2_BUCKET R2_ENDPOINT TARGET_DATABASE_URL BACKUP_ENCRYPTION_PASSPHRASE; do
  if [[ -z "${!var:-}" ]]; then
    echo "ERROR: ${var} is required." >&2
    exit 1
  fi
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/balanced-r2-restore-drill-XXXXXX")"
cleanup() {
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

LATEST_KEY="$(aws s3api list-objects-v2 \
  --bucket "$R2_BUCKET" \
  --prefix "backups/postgres/balanced-life-pg-" \
  --endpoint-url "$R2_ENDPOINT" \
  --query "reverse(sort_by(Contents[?ends_with(Key, '.dump.enc')], &LastModified))[0].Key" \
  --output text)"

if [[ -z "$LATEST_KEY" || "$LATEST_KEY" == "None" ]]; then
  echo "ERROR: No encrypted backup found in s3://${R2_BUCKET}/backups/postgres/" >&2
  exit 1
fi

ENC_FILE="${WORK_DIR}/$(basename "$LATEST_KEY")"
SHA_FILE="${ENC_FILE}.sha256"

aws s3 cp "s3://${R2_BUCKET}/${LATEST_KEY}" "$ENC_FILE" \
  --endpoint-url "$R2_ENDPOINT" \
  --only-show-errors
aws s3 cp "s3://${R2_BUCKET}/${LATEST_KEY}.sha256" "$SHA_FILE" \
  --endpoint-url "$R2_ENDPOINT" \
  --only-show-errors

bash "${SCRIPT_DIR}/pg-restore-verify.sh" "$ENC_FILE" --allow-restore-target
