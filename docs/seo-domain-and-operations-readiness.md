# Balanced Life — SEO, Custom Domain & Operations Readiness Guide

---

## 1. Google Search Console Verification & Indexing Checklist

1. Open [Google Search Console](https://search.google.com/search-console) and add a **URL prefix** property for `https://balanced-life-reader.pages.dev` (or a **Domain** property once your custom domain is active).
2. **Verification Method:**
   - **URL Prefix (current Pages domain):** Choose **HTML file** upload (place the Google-provided `google<hash>.html` file in `frontend/public/`) OR **HTML meta tag** (`<meta name="google-site-verification" content="..." />` in `frontend/index.html`).
   - **Custom Domain (recommended when domain is live):** Choose **DNS TXT record** at Cloudflare DNS.
3. Submit the sitemap URL: `https://balanced-life-reader.pages.dev/sitemap.xml` (13 public discoverable URLs).
4. Use **URL Inspection** to confirm:
   - Public routes (`/`, `/about`, `/about-author`, `/themes`, `/library`, `/sample`, `/pricing`, `/digital-edition`, `/bookstore`, `/install`, `/contact`, `/privacy`, `/terms`) return `index, follow` and valid `Organization`, `WebSite`, and `Book` JSON-LD.
   - Private/auth/premium routes (`/dashboard`, `/journal`, `/read/*`, `/login`, `/register`, `/account`, `/notifications`) and the entire Admin Portal (`https://balanced-life-admin.pages.dev`) return `noindex, nofollow` (via both `<meta name="robots">` and `X-Robots-Tag` HTTP headers) and are disallowed in `robots.txt`.

---

## 2. Custom-Domain Cutover Readiness (No Purchase Required Yet)

The frontend is pre-wired to support a custom domain with minimal configuration:

1. **Frontend (`frontend/`):**
   - `frontend/src/config/site.ts` reads `import.meta.env.VITE_SITE_ORIGIN` (defaulting to `https://balanced-life-reader.pages.dev`).
   - Set `VITE_SITE_ORIGIN=https://yourdomain.com` in Cloudflare Pages → `balanced-life-reader` → **Settings → Environment variables**.
   - Update static URLs in `frontend/index.html`, `frontend/public/robots.txt`, and `frontend/public/sitemap.xml` to `https://yourdomain.com`.
2. **Cloudflare Pages Custom Domains:**
   - Attach `yourdomain.com` (and `www.yourdomain.com` redirect) to `balanced-life-reader`.
   - Attach `admin.yourdomain.com` to `balanced-life-admin` (keeping `robots.txt: Disallow: /` and `X-Robots-Tag: noindex, nofollow`).
3. **Supabase Edge Function Origins:**
   - Update `APP_ORIGIN` and `ADMIN_ORIGIN` secrets to include the new custom domain(s) (comma-separated during cutover so both `.pages.dev` and custom domains work seamlessly during DNS propagation):
     ```bash
     npx supabase secrets set --remote=aoymshvnjqdpdyyisqxy \
       "APP_ORIGIN=https://yourdomain.com,https://balanced-life-reader.pages.dev" \
       "ADMIN_ORIGIN=https://admin.yourdomain.com,https://balanced-life-admin.pages.dev"
     ```
4. **Resend Sender Domain:**
   - Use a dedicated subdomain (e.g., `mail.yourdomain.com`) with SPF, DKIM, and DMARC before enabling `EMAIL_DELIVERY_ENABLED=true`.

---

## 3. Database Migration Version Discrepancy & Safe Reconciliation

### What Happened
During the production deployment of `feature/resend-email-integration`, migration `supabase/migrations/20261130180000_email_delivery_state_and_webhook_indexes.sql` was applied to production (`aoymshvnjqdpdyyisqxy`) via the Supabase MCP `apply_migration` tool. Because `apply_migration` generates its own UTC timestamp at execution time, `supabase_migrations.schema_migrations` recorded version **`20261130172043`** (`email_delivery_state_and_webhook_indexes`) rather than the repository filename version **`20261130180000`**.

### Impact
- **Runtime / Schema Impact:** None — all DDL changes (`delivered_at`, widened `email_queue_status_check`, both webhook indexes, and updated `reserve_email_quota_slot`) are live and verified in production.
- **CLI Impact:** Future `npx supabase db push` runs may treat `20261130180000` as unapplied unless reconciled.

### Recommended Safe Reconciliation (Zero Downtime)
Choose **one** of the following when next approving a maintenance window:
1. **Option A (Preferred — Git-only, zero DB writes):** Rename `supabase/migrations/20261130180000_email_delivery_state_and_webhook_indexes.sql` → `supabase/migrations/20261130172043_email_delivery_state_and_webhook_indexes.sql` so local migration history matches `supabase_migrations.schema_migrations` 1:1.
2. **Option B (CLI repair):** Run:
   ```bash
   npx supabase migration repair --remote=aoymshvnjqdpdyyisqxy 20261130172043 --status reverted
   npx supabase migration repair --remote=aoymshvnjqdpdyyisqxy 20261130180000 --status applied
   ```

---

## 4. Pending Email Jobs & Local Database Snapshot Limitations

### Pending / Historical Email Queue Rows
- Production `public.email_queue` currently contains **10 historical rows** (and 8 `email_delivery_events` rows) created prior to Resend activation while `EMAIL_DELIVERY_ENABLED=false`.
- **Mandatory Cutover Step:** Before ever enabling `EMAIL_DELIVERY_ENABLED=true`, invoke `POST /api/v1/admin/email/neutralize-backlog` as the Owner administrator (with MFA) so historical pending/retrying rows are marked `cancelled` and never sent unexpectedly.

### Local Pre-Migration Snapshot Limitations
- Because Docker Desktop was not running locally during the `20261130180000` migration window, `private/backups/pre-migration-20261130180000-snapshot.json` (`chmod 600`, SHA-256 verified) captured a targeted JSON snapshot of `public.email_queue`, `public.email_delivery_events`, `public.email_quota_counters`, `public.email_campaigns`, table constraints, `reserve_email_quota_slot` DDL, and live row counts across all `public.*` tables.
- **Limitation:** That JSON snapshot is **not** a full `pg_dump --format=custom` physical/logical backup of all 365 devotionals, users, journals, sequences, and RLS policies.
- **Remediation:** For full disaster-recovery backups (RPO ≤ 24h), run `scripts/ops/pg-backup.sh` with a direct PostgreSQL 16 `DATABASE_URL` (generating an authenticated AES-256-GCM `.dump.enc` archive) and verify with `scripts/ops/pg-restore-verify.sh` once off-site backup storage is approved.
