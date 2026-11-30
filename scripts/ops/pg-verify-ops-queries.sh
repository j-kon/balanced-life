#!/usr/bin/env bash
# Regression test executing the exact operational health SQL queries against an
# isolated PostgreSQL 16 database migrated with supabase/migrations/*.sql.
# Prevents schema drift (e.g. querying a nonexistent table or column).

set -euo pipefail

PRODUCTION_REF="aoymshvnjqdpdyyisqxy"

if [[ -z "${TARGET_DATABASE_URL:-}" ]]; then
  echo "ERROR: TARGET_DATABASE_URL is required." >&2
  exit 1
fi

if [[ "$TARGET_DATABASE_URL" == *"$PRODUCTION_REF"* || "$TARGET_DATABASE_URL" == *"supabase.co"* ]]; then
  echo "ABORTED: Refusing to run schema regression test against production." >&2
  exit 2
fi

SINCE_24H="$(node -e "console.log(new Date(Date.now() - 86400000).toISOString())")"

# Execute every SQL query used by collectOpsHealth in supabase/functions/_shared/routes/admin.ts
psql "$TARGET_DATABASE_URL" -v ON_ERROR_STOP=1 -v since_24h="$SINCE_24H" -q <<'SQL'
SELECT pg_database_size(current_database())::bigint AS bytes;

SELECT
  count(*) FILTER (WHERE status = 'failed' AND delivered_at >= :'since_24h')::int AS failed_24h,
  count(*) FILTER (WHERE status = 'sent' AND delivered_at >= :'since_24h')::int AS sent_24h,
  count(*) FILTER (WHERE status = 'expired' AND delivered_at >= :'since_24h')::int AS expired_24h,
  max(delivered_at) AS last_delivery_at
FROM public.notification_deliveries;

SELECT
  count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled_campaigns,
  count(*) FILTER (WHERE status IN ('enqueueing', 'sending'))::int AS active_campaigns
FROM public.admin_notification_campaigns;

SELECT count(*)::int AS active_subscriptions
FROM public.push_subscriptions
WHERE status = 'active';

SELECT value FROM public.settings WHERE key = 'last_verified_backup_at' LIMIT 1;
SQL

RECORDED_TS="$(psql "$TARGET_DATABASE_URL" -Atqc "SELECT value FROM public.settings WHERE key = 'last_verified_backup_at' LIMIT 1")"
if [[ -z "$RECORDED_TS" ]]; then
  echo "ERROR: Expected public.settings['last_verified_backup_at'] to be populated after verified backup." >&2
  exit 1
fi

echo "OPS_SCHEMA_REGRESSION_OK last_verified_backup_at=${RECORDED_TS}"
