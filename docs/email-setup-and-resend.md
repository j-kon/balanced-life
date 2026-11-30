# Balanced Life — Resend Email Integration & Password Recovery Setup Guide

> **Production Safety Status:** Email delivery is **DISABLED by default** (`EMAIL_DELIVERY_ENABLED=false`, `EMAIL_DOMAIN_VERIFIED=false`). Do **not** enable live sending in production until your sender domain DNS records are verified in Resend, historical queued rows are neutralized, and explicit approval is granted.

---

## 1. Resend Free-Tier Limits & Built-In Safeguards

Verified Resend Free Tier limits (never auto-upgrades or auto-bills):
- **Daily limit:** `100` emails / UTC day (resets at `00:00 UTC`)
- **Monthly limit:** `3,000` emails / calendar month

Balanced Life enforces hard caps in `supabase/functions/_shared/config.ts` and atomic row-locked PostgreSQL counters in `public.email_quota_counters` (`public.reserve_email_quota_slot` / `public.release_email_quota_slot`):
- `EMAIL_DAILY_LIMIT` is clamped to `<= 100`
- `EMAIL_MONTHLY_LIMIT` is clamped to `<= 3000`
- `EMAIL_TRANSACTIONAL_RESERVE` defaults to `20` emails/day reserved exclusively for transactional messages (password reset codes, password-changed confirmations, welcome emails, access/order confirmations)
- Optional emails (daily reminders, expiry reminders, admin announcements) automatically pause and defer once optional capacity (`dailyLimit - transactionalReserve = 80/day`) is reached
- Direct password-reset emails reserve an atomic quota slot **before** calling Resend and roll back both quota and reset challenge if Resend rejects the request

---

## 2. Sender Domain DNS Setup in Resend

1. Sign in to [Resend](https://resend.com) and add your sending domain (recommended: a dedicated subdomain such as `mail.yourdomain.com` so root domain reputation is isolated).
2. Add the DNS records provided by Resend at your DNS provider (e.g., Cloudflare DNS):
   - **SPF (TXT):** `v=spf1 include:amazonses.com ~all` (or the exact Resend-provided MX/TXT SPF record on the bounce subdomain)
   - **DKIM (TXT / CNAME):** All Resend-provided DKIM public key records
   - **DMARC (TXT on `_dmarc.mail.yourdomain.com`):**
     ```text
     v=DMARC1; p=quarantine; rua=mailto:dmarc@yourdomain.com; pct=100; adkim=s; aspf=s
     ```
3. Wait until Resend shows **Verified** for both SPF and DKIM.

---

## 3. Resend Webhook Setup (Delivery, Bounce & Complaint Tracking)

1. In Resend Dashboard → **Webhooks** → **Add Webhook**:
   - **Endpoint URL:** `https://<project-ref>.supabase.co/functions/v1/balanced-life-api/api/v1/webhooks/email`
   - **Events to subscribe to:**
     - `email.sent`
     - `email.delivered`
     - `email.delivery_delayed`
     - `email.bounced`
     - `email.complained`
     - `email.failed`
2. Copy the **Signing Secret** (`whsec_...`). Balanced Life verifies Resend/Svix HMAC-SHA256 signatures (`svix-id`, `svix-timestamp` within 5-minute replay window, `svix-signature`).
3. On `email.bounced` or `email.complained`, Balanced Life automatically:
   - Updates `public.email_queue.status` (`bounced` / `complained`) and records an idempotent row in `public.email_delivery_events`
   - Suppresses optional emails for that reader in `public.notification_preferences` (`email_suppressed_at`, `email_suppressed_reason`)

---

## 4. Supabase Secrets Configuration (Staging / Production)

Store all credentials **only** as Supabase Edge Function secrets (never in Git, `.env` files committed to repo, or frontend bundles):

```bash
# Keep disabled until domain is verified and backlog is neutralized
npx supabase secrets set \
  EMAIL_PROVIDER=resend \
  EMAIL_DELIVERY_ENABLED=false \
  EMAIL_DOMAIN_VERIFIED=false \
  EMAIL_API_KEY="re_xxxxxxxxxxxxxxxxx" \
  EMAIL_FROM="noreply@mail.yourdomain.com" \
  EMAIL_FROM_NAME="The Balanced Life" \
  EMAIL_REPLY_TO="support@yourdomain.com" \
  EMAIL_WEBHOOK_SECRET="whsec_xxxxxxxxxxxxxxxxx" \
  PASSWORD_RESET_HMAC_KEY="$(openssl rand -hex 32)" \
  UNSUBSCRIBE_HMAC_KEY="$(openssl rand -hex 32)" \
  EMAIL_DAILY_LIMIT=100 \
  EMAIL_MONTHLY_LIMIT=3000 \
  EMAIL_TRANSACTIONAL_RESERVE=20 \
  --project-ref <project-ref>
```

---

## 5. Safe Cutover Procedure (Preventing Historical Queue Blasts)

Before flipping `EMAIL_DELIVERY_ENABLED=true` and `EMAIL_DOMAIN_VERIFIED=true`:

1. **Apply the database migration:**
   - `supabase/migrations/20261130180000_email_delivery_state_and_webhook_indexes.sql`
2. **Deploy updated Edge Functions** (`balanced-life-api` and `balanced-life-worker`) with `EMAIL_DELIVERY_ENABLED=false`.
3. **Neutralize any historical pending/retrying email rows & campaigns** created while email was disabled:
   - Call `POST /api/v1/admin/email/neutralize-backlog` as the Owner administrator (requires MFA), OR run the equivalent SQL cutover.
4. **Enable live delivery** after confirming DNS verification:
   ```bash
   npx supabase secrets set \
     EMAIL_DELIVERY_ENABLED=true \
     EMAIL_DOMAIN_VERIFIED=true \
     --project-ref <project-ref>
   ```
5. **Send a single verified admin test email** via `POST /api/v1/admin/email/test` (`templateId: "welcome"`) and confirm `email.delivered` arrives via Resend webhook.

---

## 6. Separate Email Worker Schedule (Isolated from 5-Minute Push Scheduler)

The existing 5-minute Web Push scheduler (`balanced-life-notifications-5m`) invokes `balanced-life-worker?mode=notifications` and **never touches email**.

Only **after** live email delivery is explicitly approved, register a separate 15-minute `pg_cron` job for `?mode=email`:

```sql
-- Run ONLY after production email delivery is explicitly approved.
SELECT cron.schedule(
  'balanced-life-email-15m',
  '*/15 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://<project-ref>.supabase.co/functions/v1/balanced-life-worker?mode=email',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Worker-Secret', (
        SELECT decrypted_secret
        FROM vault.decrypted_secrets
        WHERE name = 'balanced_life_worker_secret'
        ORDER BY created_at DESC
        LIMIT 1
      )
    ),
    body := '{"mode":"email"}'::jsonb
  );
  $$
);
```

To pause email processing immediately without affecting push notifications:
```sql
SELECT cron.unschedule('balanced-life-email-15m');
```
And set `EMAIL_DELIVERY_ENABLED=false`.
