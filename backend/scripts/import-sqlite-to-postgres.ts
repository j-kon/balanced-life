import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { root } from "../src/db.js";

/**
 * Transactional SQLite-to-PostgreSQL data migration script for Balanced Life.
 *
 * Usage:
 *   # Generate transactional SQL file (dry-run / review / MCP execution):
 *   npm run db:import-postgres -- --sql-out private/backups/sqlite-to-postgres.sql
 *
 *   # Execute directly against PostgreSQL using DATABASE_URL and verify row counts:
 *   DATABASE_URL="postgresql://..." npm run db:import-postgres -- --apply
 */

const ORDERED_TABLES = [
  "settings",
  "monthly_themes",
  "subscription_plans",
  "users",
  "admin_users",
  "devotionals",
  "hardcover_inquiries",
  "password_reset_rate_events",
  "sessions",
  "password_reset_tokens",
  "admin_sessions",
  "admin_mfa_recovery_codes",
  "admin_password_reset_tokens",
  "admin_audit_logs",
  "subscriptions",
  "payments",
  "digital_purchases",
  "digital_entitlements",
  "bulk_orders",
  "printed_orders",
  "printed_order_items",
  "printed_order_access_tokens",
  "reading_progress",
  "bookmarks",
  "journal_entries",
  "notification_preferences",
  "push_subscriptions",
  "admin_notification_campaigns",
  "notification_events",
  "admin_notification_campaign_recipients",
  "notification_deliveries",
  "password_reset_codes",
  "email_campaigns",
  "email_queue",
  "admin_email_campaign_recipients",
  "email_delivery_events",
] as const;

const IDENTITY_TABLES = [
  "admin_audit_logs",
  "admin_email_campaign_recipients",
  "admin_mfa_recovery_codes",
  "admin_notification_campaign_recipients",
  "admin_notification_campaigns",
  "admin_users",
  "bulk_orders",
  "devotionals",
  "digital_entitlements",
  "digital_purchases",
  "email_campaigns",
  "email_delivery_events",
  "email_queue",
  "hardcover_inquiries",
  "journal_entries",
  "notification_deliveries",
  "notification_events",
  "password_reset_codes",
  "password_reset_rate_events",
  "payments",
  "printed_order_items",
  "printed_orders",
  "push_subscriptions",
  "subscription_plans",
  "subscriptions",
  "users",
] as const;

const BOOLEAN_COLUMNS: Record<string, ReadonlySet<string>> = {
  users: new Set(["guardian_consent_confirmed"]),
  admin_users: new Set(["mfa_enabled"]),
  admin_sessions: new Set(["mfa_verified"]),
  devotionals: new Set(["sample", "published"]),
  subscription_plans: new Set(["active"]),
  subscriptions: new Set(["cancel_at_period_end"]),
  digital_purchases: new Set(["is_renewal"]),
  digital_entitlements: new Set(["legacy_persistent", "legacy_review_required"]),
  printed_orders: new Set(["stock_deducted"]),
  notification_preferences: new Set([
    "notifications_enabled",
    "daily_reminder_enabled",
    "unread_reminder_enabled",
    "subscription_alerts_enabled",
    "purchase_alerts_enabled",
    "announcements_enabled",
    "email_daily_reminder_enabled",
    "email_announcements_enabled",
    "email_community_updates_enabled",
  ]),
  admin_notification_campaigns: new Set(["confirmed_by_admin"]),
  email_campaigns: new Set(["confirmed_by_admin"]),
};

const CONFLICT_KEYS: Record<string, string> = {
  settings: '("key") DO UPDATE SET "value" = EXCLUDED."value"',
  monthly_themes:
    '("month") DO UPDATE SET "title" = EXCLUDED."title", "description" = EXCLUDED."description"',
  subscription_plans:
    '("id") DO UPDATE SET "name" = EXCLUDED."name", "months" = EXCLUDED."months", "amount_kobo" = EXCLUDED."amount_kobo", "active" = EXCLUDED."active"',
  sessions: '("token_hash") DO NOTHING',
  password_reset_tokens: '("token_hash") DO NOTHING',
  admin_sessions: '("token_hash") DO NOTHING',
  admin_password_reset_tokens: '("token_hash") DO NOTHING',
  printed_order_access_tokens: '("token_hash") DO NOTHING',
  reading_progress: '("user_id", "devotional_id") DO NOTHING',
  bookmarks: '("user_id", "devotional_id") DO NOTHING',
  notification_preferences: '("user_id") DO NOTHING',
};

const { values } = parseArgs({
  options: {
    source: { type: "string" },
    "sql-out": { type: "string" },
    apply: { type: "boolean", default: false },
    "verify-only": { type: "boolean", default: false },
    "database-url": { type: "string" },
  },
  strict: true,
});

function resolveDbPath(raw?: string): string {
  const value =
    raw?.trim() ||
    process.env.DATABASE_PATH?.trim() ||
    resolve(root, "backend/data/devotional.sqlite");
  return isAbsolute(value) ? value : resolve(root, "backend", value);
}

function sqlLiteral(table: string, col: string, value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (BOOLEAN_COLUMNS[table]?.has(col)) {
    return Number(value) !== 0 && value !== false && value !== "false"
      ? "TRUE"
      : "FALSE";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "NULL";
    return String(value);
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  const str = String(value);
  return `'${str.replace(/'/g, "''")}'`;
}

function generateMigrationSql(db: Database.Database): {
  sql: string;
  counts: Record<string, number>;
} {
  const integrity = db.pragma("integrity_check", { simple: true });
  if (integrity !== "ok") {
    throw new Error(`SQLite integrity_check failed: ${String(integrity)}`);
  }
  const fkViolations = db.pragma("foreign_key_check") as unknown[];
  if (fkViolations.length > 0) {
    throw new Error(
      `SQLite foreign_key_check found ${fkViolations.length} violations.`,
    );
  }

  const lines: string[] = [
    "-- Transactional SQLite -> Supabase PostgreSQL data import",
    `-- Generated at ${new Date().toISOString()}`,
    "BEGIN;",
    "SET LOCAL synchronous_commit = on;",
  ];

  const counts: Record<string, number> = {};
  const deferredBulkLinks: Array<{ id: number; linkedPrintedOrderId: number }> =
    [];

  for (const table of ORDERED_TABLES) {
    const colInfo = db
      .prepare(`PRAGMA table_info("${table}")`)
      .all() as Array<{ name: string }>;
    const columns = colInfo.map((c) => c.name);
    const rows = db.prepare(`SELECT * FROM "${table}"`).all() as Array<
      Record<string, unknown>
    >;
    counts[table] = rows.length;

    if (rows.length === 0) continue;

    lines.push(`\n-- Table: public.${table} (${rows.length} rows)`);
    const colList = columns.map((c) => `"${c}"`).join(", ");
    const conflictClause =
      CONFLICT_KEYS[table] || '("id") DO NOTHING';

    const batchSize = 50;
    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      const valueTuples = batch.map((row) => {
        const tuple = columns.map((col) => {
          if (
            table === "bulk_orders" &&
            col === "linked_printed_order_id" &&
            row[col] !== null &&
            row[col] !== undefined
          ) {
            deferredBulkLinks.push({
              id: Number(row.id),
              linkedPrintedOrderId: Number(row[col]),
            });
            return "NULL";
          }
          return sqlLiteral(table, col, row[col]);
        });
        return `(${tuple.join(", ")})`;
      });

      lines.push(
        `INSERT INTO public."${table}" (${colList}) VALUES\n${valueTuples.join(",\n")}\nON CONFLICT ${conflictClause};`,
      );
    }
  }

  if (deferredBulkLinks.length > 0) {
    lines.push("\n-- Restore cyclic bulk_orders.linked_printed_order_id links");
    for (const link of deferredBulkLinks) {
      lines.push(
        `UPDATE public.bulk_orders SET linked_printed_order_id = ${link.linkedPrintedOrderId} WHERE id = ${link.id};`,
      );
    }
  }

  lines.push("\n-- Post-import security hygiene: invalidate migrated sessions & reset tokens, prevent historical queue redelivery");
  lines.push("DELETE FROM public.sessions;");
  lines.push("DELETE FROM public.admin_sessions;");
  lines.push("DELETE FROM public.password_reset_tokens;");
  lines.push("DELETE FROM public.admin_password_reset_tokens;");
  lines.push(
    `UPDATE public.password_reset_codes SET status = 'invalidated', invalidated_at = '${new Date().toISOString()}' WHERE status IN ('active', 'verified');`,
  );
  lines.push(
    `UPDATE public.email_queue SET status = 'cancelled', locked_until = NULL, last_error = 'Cancelled during migration to prevent historical redelivery', updated_at = '${new Date().toISOString()}' WHERE status IN ('pending', 'processing', 'retrying');`,
  );
  lines.push(
    `UPDATE public.email_campaigns SET status = 'paused', pause_reason = 'Paused during migration', updated_at = '${new Date().toISOString()}' WHERE status IN ('scheduled', 'queued', 'enqueueing', 'sending');`,
  );
  lines.push(
    `UPDATE public.notification_events SET push_status = 'skipped', locked_until = NULL WHERE push_status IN ('pending', 'processing');`,
  );
  lines.push(
    `UPDATE public.admin_notification_campaigns SET status = 'cancelled', updated_at = '${new Date().toISOString()}' WHERE status IN ('scheduled', 'queued', 'enqueueing');`,
  );

  lines.push("\n-- Reset all PostgreSQL identity sequences");
  for (const table of IDENTITY_TABLES) {
    lines.push(
      `SELECT setval(pg_get_serial_sequence('public.${table}', 'id'), COALESCE((SELECT MAX(id) FROM public."${table}"), 1), (SELECT MAX(id) IS NOT NULL FROM public."${table}"));`,
    );
  }

  lines.push("COMMIT;\n");

  return { sql: lines.join("\n"), counts };
}

function verifyPostgresCounts(
  databaseUrl: string,
  expectedCounts: Record<string, number>,
): { ok: boolean; mismatches: Array<{ table: string; sqlite: number; postgres: number }> } {
  const query = `SELECT json_object_agg(table_name, row_count) FROM (${ORDERED_TABLES.map(
    (t) =>
      `SELECT '${t}' AS table_name, COUNT(*)::int AS row_count FROM public."${t}"`,
  ).join(" UNION ALL ")}) AS counts;`;

  const res = spawnSync("psql", [databaseUrl, "-t", "-A", "-c", query], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`psql verification failed: ${res.stderr || res.stdout}`);
  }
  const pgCounts = JSON.parse(res.stdout.trim()) as Record<string, number>;
  const mismatches: Array<{ table: string; sqlite: number; postgres: number }> =
    [];
  const INTENTIONALLY_CLEARED_TABLES = new Set([
    "sessions",
    "admin_sessions",
    "password_reset_tokens",
    "admin_password_reset_tokens",
  ]);
  for (const table of ORDERED_TABLES) {
    const expected = INTENTIONALLY_CLEARED_TABLES.has(table)
      ? 0
      : (expectedCounts[table] ?? 0);
    const actual = pgCounts[table] ?? 0;
    if (actual !== expected) {
      mismatches.push({ table, sqlite: expected, postgres: actual });
    }
  }
  return { ok: mismatches.length === 0, mismatches };
}

const sourcePath = resolveDbPath(values.source);
if (!existsSync(sourcePath)) {
  console.error(`Source SQLite database not found: ${sourcePath}`);
  process.exit(1);
}

const sqlite = new Database(sourcePath, { readonly: true });
let generated: { sql: string; counts: Record<string, number> };
try {
  generated = generateMigrationSql(sqlite);
} finally {
  sqlite.close();
}

if (values["sql-out"]) {
  const outPath = resolve(values["sql-out"]);
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, generated.sql, { encoding: "utf8", mode: 0o600 });
}

if (values["verify-only"] || values.apply) {
  const databaseUrl =
    values["database-url"]?.trim() || process.env.DATABASE_URL?.trim() || "";
  if (!databaseUrl) {
    console.error(
      "DATABASE_URL (or --database-url) is required with --apply or --verify-only.",
    );
    process.exit(1);
  }

  if (values.apply) {
    const res = spawnSync(
      "psql",
      [databaseUrl, "-v", "ON_ERROR_STOP=1", "-f", "-"],
      {
        input: generated.sql,
        encoding: "utf8",
      },
    );
    if (res.status !== 0) {
      console.error("PostgreSQL import failed and was rolled back:");
      console.error(res.stderr || res.stdout);
      process.exit(1);
    }
  }

  const verification = verifyPostgresCounts(databaseUrl, generated.counts);
  console.log(
    JSON.stringify(
      {
        ok: verification.ok,
        mode: values.apply ? "apply_and_verify" : "verify_only",
        source: sourcePath,
        totalTables: ORDERED_TABLES.length,
        counts: generated.counts,
        mismatches: verification.mismatches,
      },
      null,
      2,
    ),
  );
  if (!verification.ok) process.exit(1);
} else {
  const nonZero = Object.fromEntries(
    Object.entries(generated.counts).filter(([, n]) => n > 0),
  );
  console.log(
    JSON.stringify(
      {
        ok: true,
        mode: "generate_sql",
        source: sourcePath,
        sqlOut: values["sql-out"] ? resolve(values["sql-out"]) : null,
        sqlBytes: Buffer.byteLength(generated.sql, "utf8"),
        totalTables: ORDERED_TABLES.length,
        nonZeroTables: nonZero,
      },
      null,
      2,
    ),
  );
}
