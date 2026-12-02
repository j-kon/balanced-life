# Balanced Life — Supabase & Vercel Migration Runbook

## 1. Provisioned Infrastructure
- **Supabase Project:** `balanced-life` (`aoymshvnjqdpdyyisqxy`)
- **Supabase URL:** `https://aoymshvnjqdpdyyisqxy.supabase.co`
- **Vercel Reader Project:** `balanced-life-reader` (Root Directory: `frontend`)
- **Vercel Admin Project:** `balanced-life-admin` (Root Directory: `admin`)

## 2. Database Migrations & Data Import

All PostgreSQL migrations are maintained in `supabase/migrations/`:
1. `20261127143358_balanced_life_postgres_baseline.sql` — 36 tables, 452 columns, 55 FKs, 44 indexes, RLS enabled on all tables.
2. `20261127143604_balanced_life_seed_default_configuration.sql` — 12 monthly themes, 4 legacy plans (inactive), 35 application settings.
3. `20261127160000_queue_workers_and_transactions.sql` — `FOR UPDATE SKIP LOCKED` queue claiming functions (`claim_due_email_queue_jobs`, `claim_due_notification_events`) and atomic `deduct_printed_book_stock_if_available`, restricted exclusively to `service_role`.

### Run the Transactional SQLite-to-PostgreSQL Import
```bash
# 1. Always verify fresh SQLite backup first
npm run db:backup -- --out private/backups/devotional-pre-supabase-migration.sqlite

# 2. Execute transactional import + identity sequence reset + 36-table row-count verification
DATABASE_URL="postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres" \
  npm run db:import-postgres -- --apply
```

## 3. Supabase Edge Function Secrets

Set server-side secrets in Supabase (never expose `SUPABASE_SERVICE_ROLE_KEY` or any secret to Vercel frontends):
```bash
npx supabase secrets set --project-ref aoymshvnjqdpdyyisqxy \
  APP_ENV=production \
  APP_ORIGIN="https://balanced-life-reader.vercel.app" \
  ADMIN_ORIGIN="https://balanced-life-admin.vercel.app" \
  ADMIN_MFA_ENCRYPTION_KEY="<32+ char random secret matching .dev-mfa.key or re-enroll MFA>" \
  WORKER_SECRET="<32+ char random secret>" \
  PASSWORD_RESET_HMAC_KEY="<32+ char random secret>" \
  UNSUBSCRIBE_HMAC_KEY="<32+ char random secret>" \
  EMAIL_PROVIDER=resend \
  EMAIL_API_KEY="<re_...>" \
  EMAIL_FROM="noreply@cossyteens.com" \
  EMAIL_FROM_NAME="The Balanced Life Devotional" \
  EMAIL_REPLY_TO="cossyteensconsult@gmail.com" \
  EMAIL_DOMAIN_VERIFIED=false \
  EMAIL_DAILY_LIMIT=100 \
  EMAIL_MONTHLY_LIMIT=3000 \
  EMAIL_TRANSACTIONAL_RESERVE=20
```
*(Keep `bankTransferEnabled=false` and receiving bank accounts disabled until staging parity and client account verification are complete; do not enable live payments or bulk email campaigns during testing.)*

## 4. Deploy Edge Functions
```bash
npx supabase functions deploy balanced-life-api --project-ref aoymshvnjqdpdyyisqxy --no-verify-jwt
npx supabase functions deploy balanced-life-worker --project-ref aoymshvnjqdpdyyisqxy --no-verify-jwt
```

## 5. Schedule Background Worker (`pg_cron` + `pg_net`)
Once `balanced-life-worker` is deployed and `WORKER_SECRET` is configured, enable `pg_cron` and `pg_net` in Supabase Dashboard → Integrations, then schedule the worker every 2 minutes:
```sql
SELECT cron.schedule(
  'balanced-life-queue-worker',
  '*/2 * * * *',
  $$
  SELECT net.http_post(
    url := 'https://aoymshvnjqdpdyyisqxy.supabase.co/functions/v1/balanced-life-worker',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Worker-Secret', '<WORKER_SECRET>'
    ),
    body := '{}'::jsonb
  );
  $$
);
```

## 6. Vercel Deployment Settings
- **`balanced-life-reader`**: Root Directory `frontend`, uses `frontend/vercel.json` for same-origin `/api/v1/*` rewrites, React Router SPA fallback, PWA `sw.js` headers, and CSP.
- **`balanced-life-admin`**: Root Directory `admin`, uses `admin/vercel.json` for same-origin `/api/v1/*` rewrites, React Router SPA fallback, `X-Robots-Tag: noindex, nofollow`, and CSP.
- Do **not** switch production DNS/traffic until staging smoke tests confirm feature parity and data integrity.

