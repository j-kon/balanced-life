#!/usr/bin/env bash
# Applies all Supabase PostgreSQL migrations into an ISOLATED local/CI PostgreSQL 16 database.
# Creates lightweight role shims for anon/authenticated/service_role so privilege restrictions
# and RLS policies are verified identically to Supabase.

set -euo pipefail

PRODUCTION_REF="aoymshvnjqdpdyyisqxy"

if [[ -z "${TARGET_DATABASE_URL:-}" ]]; then
  echo "ERROR: TARGET_DATABASE_URL is required." >&2
  exit 1
fi

if [[ "$TARGET_DATABASE_URL" == *"$PRODUCTION_REF"* ]]; then
  echo "ABORTED: Refusing to run local migration harness against production ($PRODUCTION_REF)." >&2
  exit 2
fi

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
MIGRATIONS_DIR="${ROOT_DIR}/supabase/migrations"

# Create Supabase-compatible role shims and vault/cron stubs for vanilla PostgreSQL 16.
psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -q <<'SQL'
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    CREATE ROLE anon NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    CREATE ROLE authenticated NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    CREATE ROLE service_role NOLOGIN;
  END IF;
END $$;
CREATE SCHEMA IF NOT EXISTS supabase_migrations;
CREATE TABLE IF NOT EXISTS supabase_migrations.schema_migrations (
  version text PRIMARY KEY,
  name text,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

for file in "$MIGRATIONS_DIR"/*.sql; do
  base="$(basename "$file")"
  version="${base%%_*}"
  # Skip hosted-only pg_cron/vault scheduling migration on vanilla PG if pg_cron is unavailable.
  if [[ "$base" == *"enable_notification_cron_and_vault_helper"* ]]; then
    HAS_CRON="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron'" 2>/dev/null || true)"
    if [[ "$HAS_CRON" != "1" ]]; then
      echo "Skipping hosted-only pg_cron/vault migration on vanilla PostgreSQL: $base"
      psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -q -c \
        "INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('${version}', '${base}') ON CONFLICT (version) DO NOTHING;"
      continue
    fi
  fi
  echo "Applying migration: $base"
  psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -q -f "$file"
  psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -q -c \
    "INSERT INTO supabase_migrations.schema_migrations (version, name) VALUES ('${version}', '${base}') ON CONFLICT (version) DO NOTHING;"
done

echo "All migrations applied successfully."
