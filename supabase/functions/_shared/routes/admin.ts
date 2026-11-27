import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import {
  ADMIN_ROLES,
  assertStrongAdminPassword,
  logAdminAudit,
  requireAdminPermission,
  requireOwner,
  toPublicAdmin,
} from "../auth.ts";
import { getAppSettings, updateAppSettings } from "../settings.ts";
import { hashPassword, newToken } from "../crypto.ts";
import {
  EMAIL_TEMPLATE_CATALOG,
  getEmailQuotaSnapshot,
  renderEmailTemplate,
  sendViaProvider,
  type EmailTemplateId,
} from "../email.ts";
import { computeEntitlementWindow } from "../access.ts";
import { registerAdminExtendedRoutes } from "./adminExtended.ts";

export function registerAdminRoutes(router: EdgeRouter, sql: SqlClient) {
  registerAdminExtendedRoutes(router, sql);
  router.get("/api/v1/admin/overview", async (ctx) => {
    requireAdminPermission(ctx, "overview.read");
    const [
      settings,
      readerCounts,
      devCounts,
      printedCounts,
      digitalCounts,
      quota,
      queueCounts,
      recentAudit,
    ] = await Promise.all([
      getAppSettings(sql),
      sql`SELECT COUNT(*)::int AS total FROM public.users WHERE role = 'reader'`,
      sql`
        SELECT
          COUNT(*)::int AS total,
          COUNT(*) FILTER (WHERE published = true)::int AS published,
          COUNT(*) FILTER (WHERE review_status = 'approved')::int AS approved
        FROM public.devotionals
      `,
      sql`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(final_total_kobo) FILTER (WHERE payment_status = 'paid'), 0)::bigint AS revenue_kobo
        FROM public.printed_orders
      `,
      sql`
        SELECT
          COUNT(*)::int AS total,
          COALESCE(SUM(amount_kobo) FILTER (WHERE status = 'succeeded'), 0)::bigint AS revenue_kobo
        FROM public.digital_purchases
      `,
      getEmailQuotaSnapshot(sql, ctx.config),
      sql`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('pending', 'retrying', 'processing'))::int AS queued,
          COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed
        FROM public.email_queue
      `,
      sql`SELECT * FROM public.admin_audit_logs ORDER BY id DESC LIMIT 15`,
    ]);

    const verifiedRevenueKobo =
      Number(printedCounts[0]?.revenue_kobo || 0) +
      Number(digitalCounts[0]?.revenue_kobo || 0);

    return {
      settings,
      metrics: {
        totalReaders: Number(readerCounts[0]?.total || 0),
        totalDevotionals: Number(devCounts[0]?.total || 0),
        publishedDevotionals: Number(devCounts[0]?.published || 0),
        approvedDevotionals: Number(devCounts[0]?.approved || 0),
        printedOrdersCount: Number(printedCounts[0]?.total || 0),
        digitalPurchasesCount: Number(digitalCounts[0]?.total || 0),
        verifiedRevenueKobo,
        activeAlertsCount: 0,
      },
      emailStatusSummary: {
        configured: ctx.config.email.configured,
        provider: ctx.config.email.provider,
        domainVerified: ctx.config.email.domainVerified,
        quota,
        queue: queueCounts[0] || { queued: 0, sent: 0, failed: 0 },
      },
      operationalAlerts: [],
      recentAudit,
    };
  });

  // --- Devotionals ---
  router.get("/api/v1/admin/devotionals", async (ctx) => {
    requireAdminPermission(ctx, "devotionals.read");
    const month = ctx.query.get("month");
    const reviewStatus = ctx.query.get("reviewStatus");
    const search = ctx.query.get("search")?.trim().toLowerCase() || "";
    const rows = await sql`SELECT * FROM public.devotionals ORDER BY date ASC`;
    const items = rows.filter((d) => {
      if (month && month !== "all" && Number(String(d.date).slice(5, 7)) !== Number(month)) {
        return false;
      }
      if (reviewStatus && reviewStatus !== "all" && String(d.review_status) !== reviewStatus) {
        return false;
      }
      if (search && !`${d.date} ${d.title} ${d.theme}`.toLowerCase().includes(search)) {
        return false;
      }
      return true;
    });
    return { items, total: items.length };
  });

  router.get("/api/v1/admin/devotionals/summary", async (ctx) => {
    requireAdminPermission(ctx, "devotionals.read");
    const [row] = await sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE published = true)::int AS published,
        COUNT(*) FILTER (WHERE review_status = 'approved')::int AS approved,
        COUNT(*) FILTER (WHERE review_status = 'pending_review')::int AS pending_review,
        COUNT(*) FILTER (WHERE review_status = 'needs_revision')::int AS needs_revision
      FROM public.devotionals
    `;
    return row;
  });

  router.get("/api/v1/admin/devotionals/:id", async (ctx) => {
    requireAdminPermission(ctx, "devotionals.read");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const [row] = await sql`SELECT * FROM public.devotionals WHERE id = ${id} LIMIT 1`;
    if (!row) throw new HttpError(404, "Devotional entry not found.");
    return row;
  });

  router.patch("/api/v1/admin/devotionals/:id/status", async (ctx) => {
    const admin = requireAdminPermission(ctx, "devotionals.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        published: z.boolean().optional(),
        sample: z.boolean().optional(),
        reviewStatus: z.enum(["pending_review", "needs_revision", "approved"]).optional(),
        reviewerNotes: z.string().trim().max(2000).optional(),
      })
      .parse(ctx.body);

    const [existing] = await sql`SELECT * FROM public.devotionals WHERE id = ${id} LIMIT 1`;
    if (!existing) throw new HttpError(404, "Devotional entry not found.");

    const nextReview = data.reviewStatus ?? String(existing.review_status);
    const nextPublished = data.published ?? Boolean(existing.published);
    if (nextPublished && nextReview !== "approved") {
      throw new HttpError(400, "Entries must be explicitly reviewed and marked Approved before publishing.");
    }
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.devotionals
      SET published = ${nextPublished},
          sample = ${data.sample ?? Boolean(existing.sample)},
          review_status = ${nextReview},
          reviewer_notes = ${data.reviewerNotes ?? String(existing.reviewer_notes || "")},
          reviewed_at = ${data.reviewStatus ? nowIso : existing.reviewed_at},
          updated_at = ${nowIso}
      WHERE id = ${id}
      RETURNING *
    `;
    await logAdminAudit(sql, admin, `Updated devotional status (${nextReview}, published=${nextPublished})`, "devotional", id);
    return updated;
  });

  // --- Readers & Complimentary Access ---
  router.get("/api/v1/admin/readers", async (ctx) => {
    requireAdminPermission(ctx, "readers.read");
    const rows = await sql`
      SELECT id, name, email, role, status, suspended_reason AS "suspendedReason",
             age_group AS "ageGroup", guardian_consent_confirmed AS "guardianConsentConfirmed",
             created_at AS "createdAt"
      FROM public.users
      WHERE role = 'reader'
      ORDER BY id DESC LIMIT 200
    `;
    return { items: rows, total: rows.length };
  });

  router.post("/api/v1/admin/users/:id/complimentary", async (ctx) => {
    const admin = requireAdminPermission(ctx, "readers.write");
    const userId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        months: z.coerce.number().int().min(1).max(60).default(12),
        reason: z.string().trim().min(2).max(500),
      })
      .parse(ctx.body);

    const now = new Date();
    const nowIso = now.toISOString();
    const win = computeEntitlementWindow(now, data.months);
    const [entitlement] = await sql`
      INSERT INTO public.digital_entitlements (
        user_id, edition_year, access_type, access_scope, status,
        starts_at, expires_at, duration_months, renewal_count,
        legacy_persistent, legacy_review_required,
        granted_by_admin_id, grant_reason, granted_at, updated_at
      ) VALUES (
        ${userId}, 2027, 'complimentary', 'edition_2027',
        'active',
        ${win.startsAt}, ${win.expiresAt}, ${data.months}, 0,
        false, false, ${admin.id}, ${data.reason}, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    await logAdminAudit(sql, admin, `Granted complimentary access (${data.months}m): ${data.reason}`, "user", userId);
    return { entitlement };
  });

  router.post("/api/v1/admin/users/:id/revoke-access", async (ctx) => {
    const admin = requireAdminPermission(ctx, "readers.write");
    const userId = z.coerce.number().int().positive().parse(ctx.params.id);
    const { reason } = z
      .object({ reason: z.string().trim().min(2).max(500).default("Revoked by administrator") })
      .parse(ctx.body || {});
    const nowIso = new Date().toISOString();
    const [entitlement] = await sql`
      UPDATE public.digital_entitlements
      SET status = 'revoked', revoked_at = ${nowIso}, revoke_reason = ${reason}, updated_at = ${nowIso}
      WHERE user_id = ${userId} AND status <> 'revoked'
      RETURNING *
    `;
    await logAdminAudit(sql, admin, `Revoked online access: ${reason}`, "user", userId);
    return { entitlement: entitlement || null };
  });

  // --- Printed Orders & Settings ---
  router.get("/api/v1/admin/printed-orders", async (ctx) => {
    requireAdminPermission(ctx, "printed_orders.read");
    const items = await sql`SELECT * FROM public.printed_orders ORDER BY id DESC LIMIT 200`;
    return { items, total: items.length };
  });

  router.get("/api/v1/admin/settings", async (ctx) => {
    requireAdminPermission(ctx, "settings.read");
    return await getAppSettings(sql);
  });

  router.put("/api/v1/admin/settings", async (ctx) => {
    const admin = requireAdminPermission(ctx, "settings.write");
    const updated = await updateAppSettings(sql, (ctx.body || {}) as Record<string, unknown>);
    await logAdminAudit(sql, admin, "Updated application settings", "settings", "global");
    return updated;
  });

  // --- Email Management ---
  router.get("/api/v1/admin/email/overview", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const [quota, queue, campaigns] = await Promise.all([
      getEmailQuotaSnapshot(sql, ctx.config),
      sql`SELECT * FROM public.email_queue ORDER BY id DESC LIMIT 50`,
      sql`SELECT * FROM public.email_campaigns ORDER BY id DESC LIMIT 30`,
    ]);
    return {
      configuration: {
        configured: ctx.config.email.configured,
        provider: ctx.config.email.provider,
        from: ctx.config.email.from,
        fromName: ctx.config.email.fromName,
        replyTo: ctx.config.email.replyTo,
        domainVerified: ctx.config.email.domainVerified,
      },
      quota,
      templates: EMAIL_TEMPLATE_CATALOG,
      queue,
      campaigns,
    };
  });

  router.get("/api/v1/admin/email/templates/preview", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const templateId = (ctx.query.get("templateId") || "welcome") as EmailTemplateId;
    return renderEmailTemplate(templateId, {
      name: "Preview Reader",
      code: "123456",
      orderNumber: "BLP-20270101-DEMO",
      courierName: "GIG Logistics",
      trackingReference: "GIG-2027-001",
      appUrl: ctx.config.appOrigin,
    });
  });

  router.post("/api/v1/admin/email/test", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.write");
    const { templateId } = z
      .object({ templateId: z.string().trim().min(1) })
      .parse(ctx.body);
    const rendered = renderEmailTemplate(templateId as EmailTemplateId, {
      name: admin.name,
      code: "482913",
      orderNumber: "BLP-TEST-0001",
      appUrl: ctx.config.appOrigin,
    });
    const res = await sendViaProvider(ctx.config, {
      to: admin.email,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
    });
    if (!res.ok) {
      throw new HttpError(502, res.error || "Test email delivery failed.");
    }
    return { ok: true, providerMessageId: res.providerMessageId };
  });

  router.post("/api/v1/admin/email/queue/:id/retry", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [row] = await sql`
      UPDATE public.email_queue
      SET status = 'pending', next_attempt_at = ${nowIso}, locked_until = NULL, updated_at = ${nowIso}
      WHERE id = ${id}
      RETURNING *
    `;
    if (!row) throw new HttpError(404, "Email queue item not found.");
    await logAdminAudit(sql, admin, `Queued email #${id} for retry`, "email_queue", id);
    return { item: row };
  });

  // --- Audit & Staff RBAC ---
  router.get("/api/v1/admin/activity", async (ctx) => {
    requireAdminPermission(ctx, "audit.read");
    const items = await sql`SELECT * FROM public.admin_audit_logs ORDER BY id DESC LIMIT 100`;
    return { items, total: items.length };
  });

  router.get("/api/v1/admin/staff", async (ctx) => {
    requireAdminPermission(ctx, "staff.read");
    const rows = await sql`SELECT * FROM public.admin_users ORDER BY id ASC`;
    return { items: rows.map((r) => toPublicAdmin(r, false)) };
  });

  router.post("/api/v1/admin/staff", async (ctx) => {
    const owner = requireOwner(ctx);
    const data = z
      .object({
        name: z.string().trim().min(2).max(100),
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        password: z.string().min(12).max(128),
        role: z.enum(ADMIN_ROLES as [string, ...string[]]),
      })
      .parse(ctx.body);
    assertStrongAdminPassword(data.password);
    const nowIso = new Date().toISOString();
    const passwordHash = await hashPassword(data.password);
    const [created] = await sql`
      INSERT INTO public.admin_users (
        name, email, password_hash, role, status, mfa_enabled, created_at, updated_at
      ) VALUES (
        ${data.name}, ${data.email}, ${passwordHash}, ${data.role}, 'active', false, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    await logAdminAudit(sql, owner, `Created staff administrator (${data.role})`, "admin_user", Number(created.id));
    return { staff: toPublicAdmin(created, false) };
  });

  router.delete("/api/v1/admin/staff/:id/sessions", async (ctx) => {
    const owner = requireOwner(ctx);
    const staffId = z.coerce.number().int().positive().parse(ctx.params.id);
    await sql`DELETE FROM public.admin_sessions WHERE admin_id = ${staffId}`;
    await logAdminAudit(sql, owner, `Revoked all sessions for staff #${staffId}`, "admin_user", staffId);
    return { ok: true, id: newToken(4) };
  });
}

