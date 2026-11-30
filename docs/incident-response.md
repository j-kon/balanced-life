# Balanced Life — Incident Response Playbook

## 1. Severity Levels

| Severity | Definition | Initial Response Target |
| --- | --- | --- |
| **SEV-1 (Critical)** | Complete Reader PWA or API outage, database unavailable, or suspected security/data exposure | Immediate (< 30 min) |
| **SEV-2 (High)** | Admin Portal down, authentication/MFA failing, or notification scheduler stopped > 1 hour | < 2 hours |
| **SEV-3 (Medium)** | Elevated push delivery failures, approaching 70–85% free-tier threshold, or stale backup (> 26h) | Next business day |

---

## 2. First-5-Minutes Triage Checklist

1. **Run the health monitor**:
   ```bash
   node scripts/ops/monitor-health.mjs
   ```
2. **Isolate the failing layer**:
   - `reader_pwa` / `admin_portal` failing → Check Cloudflare Pages status and latest deployment.
   - `api_liveness` (`/api/v1/health`) failing → Check Supabase Edge Function deployment (`balanced-life-api`) and logs.
   - `api_liveness` OK but `api_readiness` (`/api/v1/ready`) returning `503` → Database connectivity/pooler issue on Supabase project `aoymshvnjqdpdyyisqxy`.
3. **Correlate errors using `X-Request-Id`**:
   - Capture the `X-Request-Id` from the failing browser response or monitor output and search Supabase Edge Function logs for that exact ID.
   - All structured error logs are pre-redacted (zero passwords, tokens, emails, or journal bodies).

---

## 3. Incident Runbooks

### A. Reader PWA or Admin Portal Outage (Cloudflare Pages)
1. Check Cloudflare Dashboard → Pages → `balanced-life-reader` or `balanced-life-admin`.
2. If a recent deployment introduced a regression, roll back to the previous known-good deployment in Cloudflare Pages (instant, zero rebuild required).
3. Verify `CLOUDFLARE_PROXY_SECRET` matches the Supabase Edge Function secret if `/api/v1/*` returns `403` or `503`.

### B. Database Degradation or Unplanned Data Loss
1. Check Supabase Dashboard → Database Health & Storage Usage (`GET /api/v1/admin/ops/health` if reachable).
2. If storage approached 500 MB: prune expired sessions and old cancelled/sent queue jobs before taking further action.
3. If data corruption/loss requires recovery: follow `docs/backup-and-recovery.md` — **first restore into an isolated target database and verify integrity** before executing any cutover.

### C. Notification Scheduler or Push Delivery Failure
1. Inspect `GET /api/v1/admin/ops/health` as an MFA-verified administrator:
   - Check `notifications.schedulerLastRun` (`pg_cron` status and timestamp).
   - Check `notifications.failedDeliveries24h` and `pendingJobs`.
2. Verify `balanced-life-worker` Edge Function logs for structured errors by `X-Request-Id`.
3. Confirm `balanced_life_worker_secret` exists in Supabase Vault and VAPID keys are intact.

### D. Suspected Credential Compromise or Unauthorized Access
1. Immediately rotate affected secrets:
   - `CLOUDFLARE_PROXY_SECRET` (update in both Supabase and Cloudflare Pages).
   - `balanced_life_worker_secret` in Supabase Vault.
   - Revoke compromised admin sessions via `DELETE /api/v1/admin/staff/:id/sessions`.
2. Review `admin_audit_logs` for unauthorized changes.
3. Never rotate `ADMIN_MFA_ENCRYPTION_KEY` without planning admin MFA re-enrollment.

---

## 4. Post-Incident Review
Within 48 hours of resolving a SEV-1 or SEV-2 incident:
1. Record timeline, root cause, `X-Request-Id` references, and customer impact (without storing PII).
2. Add a regression test in `tests/` or `backend/tests/app.test.ts` covering the failure mode.
3. Update `docs/production-operations.md` or `docs/backup-and-recovery.md` if runbooks changed.
