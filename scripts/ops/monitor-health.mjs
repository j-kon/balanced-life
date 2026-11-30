#!/usr/bin/env node
/**
 * Zero-dependency Uptime, Liveness, Readiness & Alerting Monitor
 * for The Balanced Life Devotional production stack.
 *
 * Checks:
 * - Reader PWA availability (https://balanced-life-reader.pages.dev)
 * - Administrator Portal availability (https://balanced-life-admin.pages.dev)
 * - Backend API liveness (GET /api/v1/health)
 * - Backend API database readiness (GET /api/v1/ready)
 *
 * Supports:
 * - `--simulate-failure` for safe incident/alert drill testing without touching production
 * - Optional authorized webhook alerting via `ALERT_WEBHOOK_URL` (strictly redacted)
 */

const READER_URL = process.env.MONITOR_READER_URL || "https://balanced-life-reader.pages.dev";
const ADMIN_URL = process.env.MONITOR_ADMIN_URL || "https://balanced-life-admin.pages.dev";
const API_BASE =
  process.env.MONITOR_API_BASE ||
  "https://aoymshvnjqdpdyyisqxy.supabase.co/functions/v1/balanced-life-api/api/v1";
const ALERT_WEBHOOK_URL = (process.env.ALERT_WEBHOOK_URL || "").trim();
const SIMULATE_FAILURE = process.argv.includes("--simulate-failure");

async function checkEndpoint(name, url, validator) {
  const started = Date.now();
  const requestId = `mon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    const res = await fetch(url, {
      method: "GET",
      headers: { "X-Request-Id": requestId },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = await res.text();
    const latencyMs = Date.now() - started;
    const valid = validator(res.status, text);
    return {
      name,
      url,
      status: res.status,
      latencyMs,
      requestId: res.headers.get("x-request-id") || requestId,
      ok: valid,
      detail: valid ? "healthy" : `unexpected_response_http_${res.status}`,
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
    };
  }
}

async function sendAlert(summary) {
  if (!ALERT_WEBHOOK_URL) {
    return { delivered: false, reason: "no_webhook_configured" };
  }
  const body = {
    content: `[Balanced Life Ops Alert] ${summary.failedCount} check(s) failed at ${summary.timestamp}: ${summary.failedNames.join(", ")}`,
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
    return { delivered: false, reason: err instanceof Error ? err.name : "webhook_error" };
  }
}

async function main() {
  const checks = SIMULATE_FAILURE
    ? [
        {
          name: "reader_pwa",
          url: READER_URL,
          status: 503,
          latencyMs: 42,
          requestId: "sim-reader-503",
          ok: false,
          detail: "simulated_downtime_drill",
        },
        {
          name: "api_readiness",
          url: `${API_BASE}/ready`,
          status: 503,
          latencyMs: 38,
          requestId: "sim-ready-503",
          ok: false,
          detail: "simulated_db_unready_drill",
        },
      ]
    : await Promise.all([
        checkEndpoint(
          "reader_pwa",
          READER_URL,
          (status, text) => status === 200 && text.includes("<!doctype html"),
        ),
        checkEndpoint(
          "admin_portal",
          ADMIN_URL,
          (status, text) => status === 200 && text.includes("<!doctype html"),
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

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
