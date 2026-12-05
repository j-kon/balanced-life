# Balanced Life — Production Operations Guide

## 1. Production Architecture & URLs

| Component | Hosting / Tier | Production URL / Reference | Monthly Cost |
| --- | --- | --- | --- |
| Reader PWA | Cloudflare Pages (Free) | `https://devotional.cossyteens.com` (fallback: `https://balanced-life-reader.pages.dev`) | \$0 |
| Administrator Portal | Cloudflare Pages (Free) | `https://balanced-life-admin.pages.dev` | \$0 |
| Edge API & Worker | Supabase Edge Functions (Free) | Project ref `aoymshvnjqdpdyyisqxy` (`balanced-life-api`, `balanced-life-worker`) | \$0 |
| Primary Database | Supabase PostgreSQL 16 (Free) | 38 public tables, RLS enabled on all 38, zero `anon`/`authenticated` grants | \$0 |
| Scheduler | Supabase `pg_cron` + `pg_net` + Vault | Every 5 minutes (`notifications`-only mode) | \$0 |
| Uptime Monitoring | GitHub Actions (`ops-monitor.yml`) | Every 30 minutes (`scripts/ops/monitor-health.mjs`) | \$0 |

> **Current Feature Flags**: Direct bank transfer checkout (`bankTransferEnabled=false`, all receiving bank accounts disabled) and transactional email delivery remain disabled. Automatic upgrades to paid plans are **never** enabled.

---

## 2. Health, Liveness, Readiness & Ops Endpoints

| Endpoint | Access | Purpose | Details Exposed |
| --- | --- | --- | --- |
| `GET /api/v1/health` | Public | **Liveness** probe (Edge Function runtime up) | `{ status: "ok", service, timestamp }` only — no DB query, no infra details |
| `GET /api/v1/ready` | Public | **Readiness** probe (`SELECT 1` DB connectivity) | `{ status: "ready", database: "ok", timestamp }` or HTTP `503` generic message |
| `GET /api/v1/admin/ops/health` | MFA-verified Admin (`audit.read`) | **Operational telemetry** | DB size vs 500 MB free limit, notification queue & push failure counts (24h), `pg_cron` last run, backup freshness |

---

## 3. Free-Tier Monitoring & Alerting Evaluation

| Provider | Free Tier Allowance | Strengths | Recommendation |
| --- | --- | --- | --- |
| **GitHub Actions (`ops-monitor.yml`)** | Built-in scheduled checks + optional webhook | Already configured in-repo, zero new accounts, supports redacted webhook alerts | **Active Primary (\$0/mo)** |
| **UptimeRobot (Free)** | 50 monitors, 5-minute intervals, email alerts | Simple external HTTP probes for `/health`, `/ready`, Reader, and Admin | Optional secondary (owner opt-in) |
| **Better Stack / Checkly (Free)** | 10 monitors / limited checks | Richer incident timelines | Optional later if needed |

### Configuring Authorized Alerts
1. In GitHub repository **Settings → Secrets and variables → Actions**, add `ALERT_WEBHOOK_URL` pointing to an owner-controlled Slack/Discord/webhook channel.
2. Run a safe non-destructive alert drill via GitHub Actions → **Production Uptime & Health Monitor** → **Run workflow** with `simulate_failure = true` (or locally: `node scripts/ops/monitor-health.mjs --simulate-failure`).

---

## 4. Privacy-Preserving Error Telemetry & Correlation IDs

- Every request through Cloudflare Pages Functions (`frontend/functions/api/v1/[[path]].ts`, `admin/functions/api/v1/[[path]].ts`) and Supabase Edge Functions (`balanced-life-api`, `balanced-life-worker`) propagates a sanitized `X-Request-Id` header.
- Unhandled `5xx` API/worker errors emit compact structured JSON logs via `supabase/functions/_shared/telemetry.ts` with automatic redaction of JWTs, Bearer headers, passwords, secrets, push keys (`p256dh`/`auth`), and email addresses.
- Reader (`frontend/src/lib/telemetry.ts`) and Admin (`admin/src/lib/telemetry.ts`) SPAs capture render boundary exceptions (`AppErrorBoundary`), global runtime errors, and `5xx` API failures with their `X-Request-Id`, strictly rate-limited to **5 events/minute per tab**.

---

## 5. Free-Tier Resource Limits & Intervention Thresholds

| Resource | Free-Tier Limit | Warning Threshold | Critical / Action Threshold | Administrator Action |
| --- | --- | --- | --- | --- |
| **Supabase PostgreSQL Size** | 500 MB | **70% (350 MB)** | **85% (425 MB)** | Prune old `notification_jobs` / `email_queue` / expired sessions; review retention before considering any plan change |
| **Supabase Edge Function Invocations** | 500,000 / month | **70% (350,000)** | **85% (425,000)** | Increase `pg_cron` interval from 5m to 10–15m; audit client polling |
| **Cloudflare Pages Functions** | 100,000 / day | **70% (70,000)** | **85% (85,000)** | Confirm `_routes.json` restricts Functions strictly to `/api/v1/*`; check for abusive client traffic |
| **Backup Freshness** | Daily (24h RPO) | **> 26 hours** | **> 48 hours** | Run manual encrypted backup and inspect `pg-backup.yml` logs |
| **Push Failure Spike (24h)** | — | **> 10 failed jobs** | **> 25 failed jobs** | Inspect `GET /api/v1/admin/ops/health` and Edge Function logs by `X-Request-Id` |
