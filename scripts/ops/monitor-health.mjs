#!/usr/bin/env node
/**
 * Zero-dependency Uptime, Liveness, Readiness, Scheduler & Backup Freshness Monitor
 * for The Balanced Life Devotional production stack.
 *
 * Checks:
 * - Reader PWA availability (https://balanced-life-reader.pages.dev)
 * - Administrator Portal availability (https://balanced-life-admin.pages.dev)
 * - Backend API liveness (GET /api/v1/health)
 * - Backend API database readiness (GET /api/v1/ready)
 * - Optional authenticated ops telemetry (GET /api/v1/ops/health with X-Worker-Secret):
 *     * pg_cron notification scheduler execution status & freshness (<= 20 min)
 *     * Failed push delivery spike detection (>= 25 in 24h)
 *     * Backup freshness detection (age > 26h or stale)
 *     * Supabase DB free-tier critical threshold (>= 85% of 500 MB)
 */

import { fileURLToPath } from "node:url";

const READER_URL =
  process.env.MONITOR_READER_URL || "https://devotional.cossyteens.com";
const ADMIN_URL =
  process.env.MONITOR_ADMIN_URL || "https://balanced-life-admin.pages.dev";
const API_BASE =
  process.env.MONITOR_API_BASE ||
  "https://aoymshvnjqdpdyyisqxy.supabase.co/functions/v1/balanced-life-api/api/v1";
const ALERT_WEBHOOK_URL = (process.env.ALERT_WEBHOOK_URL || "").trim();
const OPS_MONITOR_SECRET = (process.env.OPS_MONITOR_SECRET || "").trim();
const AUTOMATED_BACKUPS_ENABLED =
  process.env.ENABLE_AUTOMATED_PG_BACKUPS === "true";
const SIMULATE_FAILURE = process.argv.includes("--simulate-failure");

export async function checkEndpoint(
  name,
  url,
  validator,
  extraHeaders = {},
  options = { redirect: "manual" },
) {
  const started = Date.now();
  const requestId = `mon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(url, {
      method: "GET",
      headers: { "X-Request-Id": requestId, ...extraHeaders },
      redirect: options.redirect || "manual",
      signal: controller.signal,
    });
    clearTimeout(timer);
    const location = res.headers.get("location") || "";
    const text = res.status >= 300 && res.status < 400 ? "" : await res.text();
    const latencyMs = Date.now() - started;
    const valid = validator(res.status, text, { location, headers: res.headers });
    return {
      name,
      url,
      status: res.status,
      location,
      latencyMs,
      requestId: res.headers.get("x-request-id") || requestId,
      ok: valid,
      detail: valid
        ? "healthy"
        : location
          ? `unexpected_redirect_http_${res.status}_to_${location}`
          : `unexpected_response_http_${res.status}`,
      rawBody: text,
    };
  } catch (err) {
    return {
      name,
      url,
      status: 0,
      latencyMs: Date.now() - started,
      requestId,
      ok: false,
      detail: err instanceof Error ? err.name : "fetch_error",
      rawBody: "",
    };
  }
}

export function evaluateOpsPayload(
  ops,
  options = { automatedBackupsEnabled: AUTOMATED_BACKUPS_ENABLED },
) {
  const results = [];
  const backupsRequired = Boolean(options?.automatedBackupsEnabled);

  // 1. Database free-tier threshold
  const dbPct = Number(ops?.database?.usagePercent ?? 0);
  results.push({
    name: "supabase_db_capacity",
    ok: dbPct < 85,
    detail: `usage_${dbPct}_percent`,
  });

  // 2. Notification scheduler execution & freshness (5m cron -> alert if failed or > 20m stale)
  const sched = ops?.notifications?.schedulerLastRun;
  if (sched) {
    const endMs = sched.endTime ? Date.parse(sched.endTime) : 0;
    const ageMin = endMs ? Math.round((Date.now() - endMs) / 60000) : 9999;
    const schedOk = sched.status === "succeeded" && ageMin <= 20;
    results.push({
      name: "notification_scheduler",
      ok: schedOk,
      detail: schedOk
        ? `succeeded_${ageMin}m_ago`
        : `status_${sched.status}_age_${ageMin}m`,
    });
  }

  // 3. Push delivery failures (24h)
  const failed24h = Number(ops?.notifications?.failedDeliveries24h ?? 0);
  results.push({
    name: "push_delivery_health",
    ok: failed24h < 25,
    detail: `failed_24h_${failed24h}`,
  });

  // 4. Backup freshness: treat missing ('not_recorded') as UNHEALTHY once automated backups are enabled
  const backupStatus = ops?.backups?.status || "not_recorded";
  const backupAge = ops?.backups?.ageHours;
  const backupOk = backupsRequired
    ? backupStatus === "fresh"
    : backupStatus === "fresh" || backupStatus === "not_recorded";
  results.push({
    name: "backup_freshness",
    ok: backupOk,
    detail:
      backupAge !== null && backupAge !== undefined
        ? `${backupStatus}_${backupAge}h`
        : backupsRequired
          ? "missing_required_backup_record"
          : "not_recorded_backups_disabled",
  });

  return results;
}

async function sendAlert(summary) {
  if (!ALERT_WEBHOOK_URL) {
    return { delivered: false, reason: "no_webhook_configured" };
  }
  const body = {
    username: "Balanced Life Ops Monitor",
    content: `**[Balanced Life Ops Alert]** ${summary.failedCount} check(s) failed at \`${summary.timestamp}\`: \`${summary.failedNames.join(", ")}\`${summary.simulated ? " *(simulated drill)*" : ""}`,
    service: "balanced-life-monitor",
    timestamp: summary.timestamp,
    simulated: summary.simulated,
    failedChecks: summary.failedNames,
  };
  try {
    const res = await fetch(ALERT_WEBHOOK_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { delivered: res.ok, status: res.status };
  } catch (err) {
    return {
      delivered: false,
      reason: err instanceof Error ? err.name : "webhook_error",
    };
  }
}

async function main() {
  const checks = [];

  if (SIMULATE_FAILURE) {
    checks.push(
      {
        name: "reader_pwa",
        status: 503,
        latencyMs: 42,
        requestId: "sim-reader-503",
        ok: false,
        detail: "simulated_downtime_drill",
      },
      {
        name: "api_readiness",
        status: 503,
        latencyMs: 38,
        requestId: "sim-ready-503",
        ok: false,
        detail: "simulated_db_unready_drill",
      },
      {
        name: "notification_scheduler",
        status: 200,
        latencyMs: 12,
        requestId: "sim-sched-fail",
        ok: false,
        detail: "simulated_scheduler_stalled_45m",
      },
      {
        name: "backup_freshness",
        status: 200,
        latencyMs: 10,
        requestId: "sim-backup-stale",
        ok: false,
        detail: "simulated_stale_30h",
      },
    );
  } else {
    const base = await Promise.all([
      checkEndpoint(
        "reader_pwa",
        READER_URL,
        (status, text, meta) =>
          status === 200 &&
          !meta?.location &&
          /<!doctype html/i.test(text) &&
          /the balanced life devotional/i.test(text),
      ),
      checkEndpoint(
        "admin_portal",
        ADMIN_URL,
        (status, text, meta) =>
          status === 200 && !meta?.location && /<!doctype html/i.test(text),
      ),
      checkEndpoint("api_liveness", `${API_BASE}/health`, (status, text) => {
        if (status !== 200) return false;
        try {
          return JSON.parse(text).status === "ok";
        } catch {
          return false;
        }
      }),
      checkEndpoint("api_readiness", `${API_BASE}/ready`, (status, text) => {
        if (status !== 200) return false;
        try {
          const parsed = JSON.parse(text);
          return parsed.status === "ready" && parsed.database === "ok";
        } catch {
          return false;
        }
      }),
    ]);

    for (const item of base) {
      checks.push({
        name: item.name,
        url: item.url,
        status: item.status,
        latencyMs: item.latencyMs,
        requestId: item.requestId,
        ok: item.ok,
        detail: item.detail,
      });
    }

    if (OPS_MONITOR_SECRET) {
      const opsRes = await checkEndpoint(
        "ops_health_endpoint",
        `${API_BASE}/ops/health`,
        (status) => status === 200,
        { "X-Monitor-Secret": OPS_MONITOR_SECRET },
      );
      if (!opsRes.ok) {
        checks.push({
          name: opsRes.name,
          status: opsRes.status,
          latencyMs: opsRes.latencyMs,
          requestId: opsRes.requestId,
          ok: false,
          detail: opsRes.detail,
        });
      } else {
        const parsed = JSON.parse(opsRes.rawBody);
        for (const sub of evaluateOpsPayload(parsed)) {
          checks.push({
            name: sub.name,
            status: 200,
            latencyMs: opsRes.latencyMs,
            requestId: opsRes.requestId,
            ok: sub.ok,
            detail: sub.detail,
          });
        }
      }
    }
  }

  const failed = checks.filter((c) => !c.ok);
  const summary = {
    ok: failed.length === 0,
    simulated: SIMULATE_FAILURE,
    timestamp: new Date().toISOString(),
    failedCount: failed.length,
    failedNames: failed.map((c) => c.name),
    checks,
  };

  let alertResult = { delivered: false, reason: "all_healthy" };
  if (failed.length > 0) {
    alertResult = await sendAlert(summary);
  }

  console.log(JSON.stringify({ ...summary, alert: alertResult }, null, 2));
  if (failed.length > 0 && !SIMULATE_FAILURE) {
    process.exitCode = 1;
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
