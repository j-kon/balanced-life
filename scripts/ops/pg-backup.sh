#!/usr/bin/env bash
# Production PostgreSQL Authenticated Encrypted Backup Script
#
# - Dumps public (+ supabase_migrations when present) via pg_dump custom format
# - Encrypts with authenticated AES-256-GCM + scrypt (scripts/ops/backup-crypto.mjs)
# - Computes mandatory SHA-256 integrity checksums
# - Enforces REQUIRE_PERSISTENT_STORAGE=true in scheduled jobs so backups NEVER
#   report success when only saved to ephemeral runner disks
# - Verifies remote upload size via S3/R2 head-object and prunes expired remote
#   & local artifacts beyond RETENTION_DAYS (default: 30)

set -euo pipefail

umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BACKUP_DIR="${BACKUP_DIR:-private/backups/postgres}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
BACKUP_PREFIX="${BACKUP_PREFIX:-balanced-life-pg}"
BACKUP_UPLOAD_ENABLED="${BACKUP_UPLOAD_ENABLED:-false}"
REQUIRE_PERSISTENT_STORAGE="${REQUIRE_PERSISTENT_STORAGE:-false}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is required." >&2
  exit 1
fi

if [[ -z "${BACKUP_ENCRYPTION_PASSPHRASE:-}" || "${#BACKUP_ENCRYPTION_PASSPHRASE}" -lt 24 ]]; then
  echo "ERROR: BACKUP_ENCRYPTION_PASSPHRASE must be set and at least 24 characters long." >&2
  exit 1
fi

if [[ "$REQUIRE_PERSISTENT_STORAGE" == "true" && "$BACKUP_UPLOAD_ENABLED" != "true" ]]; then
  echo "ERROR: REQUIRE_PERSISTENT_STORAGE=true requires BACKUP_UPLOAD_ENABLED=true with configured off-site storage. Refusing to report success for an ephemeral local-only backup." >&2
  exit 1
fi

for cmd in pg_dump psql node; do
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

DUMP_SCHEMAS=("--schema=public")
HAS_MIGRATIONS_SCHEMA="$(psql "$DATABASE_URL" -Atqc "SELECT 1 FROM information_schema.schemata WHERE schema_name = 'supabase_migrations'" 2>/dev/null || true)"
if [[ "$HAS_MIGRATIONS_SCHEMA" == "1" ]]; then
  DUMP_SCHEMAS+=("--schema=supabase_migrations")
fi

PG_SERVER_VERSION="$(psql "$DATABASE_URL" -Atqc "SHOW server_version" 2>/dev/null | awk '{print $1}' || echo "unknown")"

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

# Authenticated AES-256-GCM encryption (AEAD) with scrypt KDF.
node "${SCRIPT_DIR}/backup-crypto.mjs" encrypt "$RAW_DUMP" "$ENC_PATH"
chmod 600 "$ENC_PATH"
rm -f "$RAW_DUMP"

ENC_BYTES="$(wc -c < "$ENC_PATH" | tr -d ' ')"
ENC_SHA256="$(hash_file "$ENC_PATH")"
printf '%s  %s\n' "$ENC_SHA256" "$ENC_NAME" > "$SHA_PATH"
chmod 600 "$SHA_PATH"

UPLOAD_STATUS="skipped_local_only"
REMOTE_VERIFIED="false"
REMOTE_PRUNED_COUNT=0
BACKUP_TIMESTAMP_RECORDED="false"
VERIFIED_AT_ISO="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RECORD_BACKUP_TIMESTAMP="${RECORD_BACKUP_TIMESTAMP:-false}"

if [[ "$BACKUP_UPLOAD_ENABLED" == "true" ]]; then
  STORAGE_BACKEND="${BACKUP_STORAGE_BACKEND:-auto}"
  if [[ "$STORAGE_BACKEND" == "auto" ]]; then
    if [[ -n "${BACKUP_GITHUB_REPO:-}" && -n "${BACKUP_GITHUB_TOKEN:-}" ]]; then
      STORAGE_BACKEND="github_private_repo"
    elif [[ -n "${R2_BUCKET:-}" && -z "${BACKUP_GITHUB_REPO:-}" ]]; then
      STORAGE_BACKEND="r2"
    elif [[ -n "${R2_BUCKET:-}" ]]; then
      STORAGE_BACKEND="r2"
    else
      echo "ERROR: BACKUP_UPLOAD_ENABLED=true requires either (BACKUP_GITHUB_REPO + BACKUP_GITHUB_TOKEN) or (R2_BUCKET + R2_ENDPOINT)." >&2
      exit 1
    fi
  fi

  if [[ "$STORAGE_BACKEND" == "github_private_repo" ]]; then
    if [[ -z "${BACKUP_GITHUB_REPO:-}" || -z "${BACKUP_GITHUB_TOKEN:-}" ]]; then
      echo "ERROR: BACKUP_STORAGE_BACKEND=github_private_repo requires BACKUP_GITHUB_REPO and BACKUP_GITHUB_TOKEN." >&2
      exit 1
    fi
    if ! command -v curl >/dev/null 2>&1; then
      echo "ERROR: curl is required for GitHub private repository off-site upload." >&2
      exit 1
    fi

    # Hard security guard: NEVER upload encrypted DB backups to a public repository.
    REPO_META="$(curl -fsSL \
      -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      "https://api.github.com/repos/${BACKUP_GITHUB_REPO}")"
    IS_PRIVATE="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.private === true ? "true" : "false");' "$REPO_META")"
    if [[ "$IS_PRIVATE" != "true" ]]; then
      echo "ABORTED: Refusing to upload backups to non-private repository '${BACKUP_GITHUB_REPO}'." >&2
      exit 2
    fi

    RELEASE_TAG="backup-${TIMESTAMP}"
    RELEASE_PAYLOAD="$(node -e 'console.log(JSON.stringify({ tag_name: process.argv[1], name: "Encrypted PG Backup " + process.argv[2], body: "Automated AES-256-GCM encrypted PostgreSQL backup (" + process.argv[2] + ").", draft: false, prerelease: false }));' "$RELEASE_TAG" "$TIMESTAMP")"
    RELEASE_RESP="$(curl -fsSL -X POST \
      -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      -H "X-GitHub-Api-Version: 2022-11-28" \
      -H "Content-Type: application/json" \
      -d "$RELEASE_PAYLOAD" \
      "https://api.github.com/repos/${BACKUP_GITHUB_REPO}/releases")"
    RELEASE_ID="$(node -e 'const d = JSON.parse(process.argv[1]); if (!d.id) process.exit(1); console.log(d.id);' "$RELEASE_RESP")"

    UPLOAD_BASE="https://uploads.github.com/repos/${BACKUP_GITHUB_REPO}/releases/${RELEASE_ID}/assets"

    ENC_ASSET_RESP="$(curl -fsSL -X POST \
      -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      -H "Content-Type: application/octet-stream" \
      --data-binary "@${ENC_PATH}" \
      "${UPLOAD_BASE}?name=${ENC_NAME}")"
    REMOTE_SIZE="$(node -e 'const d = JSON.parse(process.argv[1]); console.log(d.size ?? "");' "$ENC_ASSET_RESP")"
    if [[ "$REMOTE_SIZE" != "$ENC_BYTES" ]]; then
      echo "ERROR: Remote backup asset size mismatch (expected ${ENC_BYTES}, got ${REMOTE_SIZE})." >&2
      exit 1
    fi

    curl -fsSL -X POST \
      -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
      -H "Accept: application/vnd.github+json" \
      -H "Content-Type: text/plain" \
      --data-binary "@${SHA_PATH}" \
      "${UPLOAD_BASE}?name=${ENC_NAME}.sha256" >/dev/null

    REMOTE_VERIFIED="true"
    UPLOAD_STATUS="uploaded_and_verified_github_private_repo"
    if [[ "${DEFER_BACKUP_TIMESTAMP_RECORD:-false}" != "true" ]]; then
      RECORD_BACKUP_TIMESTAMP="true"
    fi

    # Enforce remote retention policy: delete backup-* releases & tags older than RETENTION_DAYS.
    if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && [[ "$RETENTION_DAYS" -gt 0 ]]; then
      CUTOFF_MS="$(node -e "console.log(Date.now() - ${RETENTION_DAYS} * 86400000)")"
      RELEASES_JSON="$(curl -fsSL \
        -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
        -H "Accept: application/vnd.github+json" \
        -H "X-GitHub-Api-Version: 2022-11-28" \
        "https://api.github.com/repos/${BACKUP_GITHUB_REPO}/releases?per_page=100" || echo "[]")"
      EXPIRED_RELEASES="$(node -e '
        const list = JSON.parse(process.argv[1] || "[]");
        const cutoff = Number(process.argv[2]);
        for (const r of list) {
          if (typeof r.tag_name !== "string" || !r.tag_name.startsWith("backup-")) continue;
          const created = Date.parse(r.created_at || "");
          if (Number.isFinite(created) && created < cutoff) {
            console.log(`${r.id} ${r.tag_name}`);
          }
        }
      ' "$RELEASES_JSON" "$CUTOFF_MS")"
      while IFS=' ' read -r rel_id rel_tag; do
        [[ -n "$rel_id" && -n "$rel_tag" ]] || continue
        curl -fsSL -X DELETE \
          -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
          -H "Accept: application/vnd.github+json" \
          -H "X-GitHub-Api-Version: 2022-11-28" \
          "https://api.github.com/repos/${BACKUP_GITHUB_REPO}/releases/${rel_id}" >/dev/null || true
        curl -fsSL -X DELETE \
          -H "Authorization: Bearer ${BACKUP_GITHUB_TOKEN}" \
          -H "Accept: application/vnd.github+json" \
          -H "X-GitHub-Api-Version: 2022-11-28" \
          "https://api.github.com/repos/${BACKUP_GITHUB_REPO}/git/refs/tags/${rel_tag}" >/dev/null || true
        REMOTE_PRUNED_COUNT=$((REMOTE_PRUNED_COUNT + 1))
      done <<< "$EXPIRED_RELEASES"
    fi
  elif [[ "$STORAGE_BACKEND" == "r2" ]]; then
    if [[ -z "${R2_BUCKET:-}" || -z "${R2_ENDPOINT:-}" ]]; then
      echo "ERROR: BACKUP_STORAGE_BACKEND=r2 requires R2_BUCKET and R2_ENDPOINT." >&2
      exit 1
    fi
    if ! command -v aws >/dev/null 2>&1; then
      echo "ERROR: AWS CLI (S3-compatible) is required for R2/S3 off-site upload." >&2
      exit 1
    fi

    REMOTE_KEY="backups/postgres/${ENC_NAME}"
    REMOTE_SHA_KEY="backups/postgres/${ENC_NAME}.sha256"

    aws s3 cp "$ENC_PATH" "s3://${R2_BUCKET}/${REMOTE_KEY}" \
      --endpoint-url "$R2_ENDPOINT" \
      --storage-class STANDARD \
      --only-show-errors
    aws s3 cp "$SHA_PATH" "s3://${R2_BUCKET}/${REMOTE_SHA_KEY}" \
      --endpoint-url "$R2_ENDPOINT" \
      --storage-class STANDARD \
      --only-show-errors

    # Verify remote persistence and byte-length integrity.
    REMOTE_SIZE="$(aws s3api head-object \
      --bucket "$R2_BUCKET" \
      --key "$REMOTE_KEY" \
      --endpoint-url "$R2_ENDPOINT" \
      --query 'ContentLength' \
      --output text)"
    if [[ "$REMOTE_SIZE" != "$ENC_BYTES" ]]; then
      echo "ERROR: Remote backup size mismatch (expected ${ENC_BYTES}, got ${REMOTE_SIZE})." >&2
      exit 1
    fi
    REMOTE_VERIFIED="true"
    UPLOAD_STATUS="uploaded_and_verified_r2"
    if [[ "${DEFER_BACKUP_TIMESTAMP_RECORD:-false}" != "true" ]]; then
      RECORD_BACKUP_TIMESTAMP="true"
    fi

    # Enforce remote retention policy (prune encrypted artifacts older than RETENTION_DAYS).
    if [[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && [[ "$RETENTION_DAYS" -gt 0 ]]; then
      CUTOFF_ISO="$(node -e "console.log(new Date(Date.now() - ${RETENTION_DAYS} * 86400000).toISOString())")"
      EXPIRED_KEYS="$(aws s3api list-objects-v2 \
        --bucket "$R2_BUCKET" \
        --prefix "backups/postgres/${BACKUP_PREFIX}-" \
        --endpoint-url "$R2_ENDPOINT" \
        --query "Contents[?LastModified<='${CUTOFF_ISO}'].Key" \
        --output text 2>/dev/null || true)"
      for key in $EXPIRED_KEYS; do
        [[ -n "$key" && "$key" != "None" ]] || continue
        aws s3 rm "s3://${R2_BUCKET}/${key}" --endpoint-url "$R2_ENDPOINT" --only-show-errors
        REMOTE_PRUNED_COUNT=$((REMOTE_PRUNED_COUNT + 1))
      done
    fi

    # Cloudflare R2 Free Tier storage safeguard (10 GB free limit -> warn at 7 GB, abort at 8.5 GB).
    R2_TOTAL_BYTES="$(aws s3api list-objects-v2 \
      --bucket "$R2_BUCKET" \
      --prefix "backups/postgres/" \
      --endpoint-url "$R2_ENDPOINT" \
      --query 'sum(Contents[].Size) || `0`' \
      --output text 2>/dev/null || echo "0")"
    R2_FREE_LIMIT_BYTES=$((10 * 1024 * 1024 * 1024))
    R2_WARN_BYTES=$((7 * 1024 * 1024 * 1024))
    R2_CRIT_BYTES=$((85 * R2_FREE_LIMIT_BYTES / 100))
    if [[ "$R2_TOTAL_BYTES" =~ ^[0-9]+$ ]]; then
      if [[ "$R2_TOTAL_BYTES" -ge "$R2_CRIT_BYTES" ]]; then
        echo "ERROR: R2 backup storage reached ${R2_TOTAL_BYTES} bytes (>= 85% of 10 GB free tier). Operator intervention required." >&2
        exit 1
      elif [[ "$R2_TOTAL_BYTES" -ge "$R2_WARN_BYTES" ]]; then
        echo "WARNING: R2 backup storage reached ${R2_TOTAL_BYTES} bytes (>= 70% of 10 GB free tier)." >&2
      fi
    fi
  else
    echo "ERROR: Unsupported BACKUP_STORAGE_BACKEND='${STORAGE_BACKEND}'. Use 'github_private_repo' or 'r2'." >&2
    exit 1
  fi
fi

# Record verified backup timestamp in public.settings ONLY after persistent off-site
# verification succeeds (or when explicitly requested in an isolated CI/test run).
if [[ "$RECORD_BACKUP_TIMESTAMP" == "true" ]]; then
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -q \
    -v verified_at="$VERIFIED_AT_ISO" <<'SQL'
INSERT INTO public.settings (key, value)
VALUES ('last_verified_backup_at', :'verified_at')
ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
SQL
  BACKUP_TIMESTAMP_RECORDED="true"
fi

# Enforce local retention policy.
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
    "cipher": "aes-256-gcm",
    "authenticated": true,
    "kdf": "scrypt",
    "scryptN": 65536
  },
  "artifact": {
    "filename": "${ENC_NAME}",
    "encryptedBytes": ${ENC_BYTES},
    "rawDumpBytes": ${RAW_BYTES},
    "encryptedSha256": "${ENC_SHA256}",
    "rawDumpSha256": "${RAW_SHA256}"
  },
  "retentionDays": ${RETENTION_DAYS},
  "prunedLocalExpiredFiles": ${PRUNED_COUNT},
  "prunedRemoteExpiredFiles": ${REMOTE_PRUNED_COUNT},
  "persistentStorageRequired": ${REQUIRE_PERSISTENT_STORAGE},
  "remoteVerified": ${REMOTE_VERIFIED},
  "backupTimestampRecorded": ${BACKUP_TIMESTAMP_RECORDED},
  "offsiteUploadStatus": "${UPLOAD_STATUS}"
}
EOF
chmod 600 "$REPORT_PATH"

cat "$REPORT_PATH"
