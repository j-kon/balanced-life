import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError, type RouteContext } from "../http.ts";
import {
  ADMIN_ROLES,
  assertStrongAdminPassword,
  logAdminAudit,
  requireAdminPermission,
  requireOwner,
  toPublicAdmin,
} from "../auth.ts";
import { getAppSettings, updateAppSettings } from "../settings.ts";
import { hashPassword, newToken, safeEqualStrings } from "../crypto.ts";
import {
  EMAIL_TEMPLATE_CATALOG,
  getEmailQuotaSnapshot,
  renderEmailTemplate,
  sendViaProvider,
  type EmailTemplateId,
} from "../email.ts";
import { computeEntitlementWindow } from "../access.ts";
import { registerAdminExtendedRoutes } from "./adminExtended.ts";
import { formatCampaignSummary, formatNotificationEvent } from "../notifications.ts";
import {
  formatAdminBulkOrder,
  formatAdminDevotional,
  formatAdminDigitalPurchase,
  formatAdminInquiry,
  formatAdminPayment,
  formatAdminPlan,
  formatAdminPrintedOrder,
} from "../formatters.ts";

export function registerAdminRoutes(router: EdgeRouter, sql: SqlClient) {
  registerAdminExtendedRoutes(router, sql);
  router.get("/api/v1/admin/overview", async (ctx) => {
    requireAdminPermission(ctx, "overview.read");
    const [
      settings,
      userRows,
      entRows,
      devRows,
      themeRows,
      planRows,
      paymentRows,
      digitalRows,
      printedRows,
      bulkRows,
      inquiryRows,
      quota,
      queueCounts,
      pushDevicesRow,
      recentNotifEvents,
      notifCampaigns,
      recentAuditRows,
      completionCountRow,
      bookmarkCountRow,
    ] = await Promise.all([
      getAppSettings(sql),
      sql`SELECT * FROM public.users WHERE role = 'reader' ORDER BY id DESC LIMIT 500`,
      sql`SELECT * FROM public.digital_entitlements ORDER BY id DESC`,
      sql`SELECT * FROM public.devotionals ORDER BY date ASC`,
      sql`SELECT * FROM public.monthly_themes ORDER BY month ASC`,
      sql`SELECT * FROM public.subscription_plans ORDER BY id ASC`,
      sql`
        SELECT p.*, u.name AS user_name, u.email AS user_email, sp.name AS plan_name
        FROM public.payments p
        LEFT JOIN public.users u ON u.id = p.user_id
        LEFT JOIN public.subscription_plans sp ON sp.id = p.plan_id
        ORDER BY p.id DESC LIMIT 200
      `,
      sql`
        SELECT dp.*, u.name AS user_name, u.email AS user_email
        FROM public.digital_purchases dp
        LEFT JOIN public.users u ON u.id = dp.user_id
        ORDER BY dp.id DESC LIMIT 200
      `,
      sql`SELECT * FROM public.printed_orders ORDER BY id DESC LIMIT 200`,
      sql`SELECT * FROM public.bulk_orders ORDER BY id DESC LIMIT 200`,
      sql`SELECT * FROM public.hardcover_inquiries ORDER BY id DESC LIMIT 200`,
      getEmailQuotaSnapshot(sql, ctx.config),
      sql`
        SELECT
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'retrying')::int AS retrying,
          COUNT(*) FILTER (WHERE status IN ('pending', 'retrying', 'processing'))::int AS queued,
          COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
          COUNT(*) FILTER (WHERE status = 'bounced')::int AS bounced,
          COUNT(*) FILTER (WHERE status = 'suppressed')::int AS suppressed
        FROM public.email_queue
      `,
      sql`SELECT COUNT(*)::int AS total FROM public.push_subscriptions WHERE status = 'active'`,
      sql`SELECT * FROM public.notification_events ORDER BY id DESC LIMIT 20`,
      sql`SELECT * FROM public.admin_notification_campaigns ORDER BY id DESC LIMIT 20`,
      sql`SELECT * FROM public.admin_audit_logs ORDER BY id DESC LIMIT 50`,
      sql`SELECT COUNT(*)::int AS total FROM public.reading_progress`,
      sql`SELECT COUNT(*)::int AS total FROM public.bookmarks`,
    ]);

    const entByUser = new Map<number, Record<string, unknown>>();
    for (const e of entRows) {
      const uid = Number(e.user_id);
      if (!entByUser.has(uid)) entByUser.set(uid, e);
    }

    const nowIso = new Date().toISOString();
    let activeOnlineReaders = 0;
    let scheduledOnlineReaders = 0;
    let paidOnlineReaders = 0;
    let complimentaryOnlineReaders = 0;
    let expiredOnlineAccess = 0;
    let revokedOnlineAccess = 0;

    const users = userRows.map((u) => {
      const uid = Number(u.id);
      const ent = entByUser.get(uid) ?? null;
      let onlineAccessStatus: "active" | "scheduled" | "expired" | "revoked" | "pending_payment" | "none" = "none";
      if (ent) {
        const st = String(ent.status || "");
        const startsAt = ent.starts_at ? String(ent.starts_at) : null;
        const expiresAt = ent.expires_at ? String(ent.expires_at) : null;
        const legacy = Boolean(ent.legacy_persistent);
        if (st === "revoked" || st === "refunded") {
          onlineAccessStatus = "revoked";
          revokedOnlineAccess += 1;
        } else if (legacy || (startsAt && startsAt <= nowIso && (!expiresAt || expiresAt > nowIso))) {
          onlineAccessStatus = "active";
          activeOnlineReaders += 1;
          if (String(ent.access_type || "paid") === "complimentary") complimentaryOnlineReaders += 1;
          else paidOnlineReaders += 1;
        } else if (startsAt && startsAt > nowIso) {
          onlineAccessStatus = "scheduled";
          scheduledOnlineReaders += 1;
        } else {
          onlineAccessStatus = "expired";
          expiredOnlineAccess += 1;
        }
      }
      return {
        id: uid,
        name: String(u.name || ""),
        email: String(u.email || ""),
        role: "reader" as const,
        status: (u.status === "suspended" ? "suspended" : "active") as "active" | "suspended",
        suspendedReason: String(u.suspended_reason || ""),
        ageGroup: String(u.age_group || "18_25"),
        guardianConsentConfirmed: Boolean(u.guardian_consent_confirmed),
        createdAt: String(u.created_at || ""),
        subscription: null,
        digitalEntitlement: ent
          ? {
              id: Number(ent.id),
              userId: uid,
              editionYear: Number(ent.edition_year || 2027),
              status: String(ent.status || "active"),
              startsAt: ent.starts_at ? String(ent.starts_at) : null,
              expiresAt: ent.expires_at ? String(ent.expires_at) : null,
              grantedAt: String(ent.granted_at || ent.created_at || ""),
              legacyPersistent: Boolean(ent.legacy_persistent),
            }
          : null,
        hasDigitalEdition: onlineAccessStatus === "active" || onlineAccessStatus === "scheduled",
        onlineAccessActive: onlineAccessStatus === "active",
        onlineAccessStatus,
        onlineAccessStartsAt: ent?.starts_at ? String(ent.starts_at) : null,
        onlineAccessExpiresAt: ent?.expires_at ? String(ent.expires_at) : null,
        onlineAccessDaysRemaining: null,
        planName: null,
        accessType: ent ? (String(ent.access_type || "paid") === "complimentary" ? "complimentary" : "paid") : null,
        subscriptionStatus: onlineAccessStatus,
        expiresAt: ent?.expires_at ? String(ent.expires_at) : null,
        renewalMode: "manual" as const,
        cancelAtPeriodEnd: false,
        grantReason: String(ent?.grant_reason || ""),
      };
    });

    const devotionals = devRows.map((d) => ({
      id: Number(d.id),
      date: String(d.date),
      month: Number(String(d.date).slice(5, 7)) || 1,
      title: String(d.title || ""),
      theme: String(d.theme || ""),
      bibleText: String(d.bible_text || ""),
      memoryVerse: String(d.memory_verse || ""),
      reflection: String(d.reflection || ""),
      thinkAbout: String(d.think_about || ""),
      prayer: String(d.prayer || ""),
      challenge: String(d.challenge || ""),
      sample: Boolean(d.sample),
      published: Boolean(d.published),
      reviewStatus: String(d.review_status || "draft"),
      authorNotes: String(d.author_notes || ""),
      updatedAt: String(d.updated_at || d.created_at || ""),
    }));

    const themes = themeRows.map((t) => ({
      month: Number(t.month),
      title: String(t.title || ""),
      description: String(t.description || ""),
    }));

    const published = devotionals.filter((d) => d.published).length;
    const approvedReadings = devotionals.filter((d) => d.reviewStatus === "approved").length;
    const approvedUnpublishedReadings = devotionals.filter((d) => d.reviewStatus === "approved" && !d.published).length;
    const pendingReviewReadings = devotionals.filter((d) => d.reviewStatus === "pending_review").length;
    const needsRevisionReadings = devotionals.filter((d) => d.reviewStatus === "needs_revision").length;
    const drafts = devotionals.length - published;

    const printedBookRevenueKobo = printedRows
      .filter((o) => String(o.payment_status) === "paid")
      .reduce((acc, o) => acc + Number(o.final_total_kobo || 0), 0);
    const digitalRevenueKobo = digitalRows
      .filter((p) => String(p.status) === "succeeded")
      .reduce((acc, p) => acc + Number(p.amount_kobo || 0), 0);
    const verifiedRevenueKobo = printedBookRevenueKobo + digitalRevenueKobo;

    const qc = queueCounts[0] || {
      pending: 0,
      retrying: 0,
      queued: 0,
      sent: 0,
      failed: 0,
      bounced: 0,
      suppressed: 0,
    };

    const audit = recentAuditRows.map((a) => ({
      id: Number(a.id),
      actorAdminId: a.actor_admin_id ? Number(a.actor_admin_id) : null,
      actorName: String(a.actor_name || ""),
      actorEmail: String(a.actor_email || ""),
      action: String(a.action || ""),
      targetType: String(a.target_type || ""),
      targetId: a.target_id ? String(a.target_id) : null,
      details: a.details_json ? String(a.details_json) : "",
      ipAddress: String(a.ip_address || ""),
      createdAt: String(a.created_at || ""),
    }));

    const formattedCampaigns = await Promise.all(
      notifCampaigns.map((c) => formatCampaignSummary(sql, c)),
    );
    const enabledAccountRows = await sql`
      SELECT COUNT(*)::int AS enabled_count
      FROM public.bank_accounts
      WHERE enabled = true AND currency = 'NGN'
    `;
    const paymentsAvailable = Boolean(
      settings.bankTransferEnabled && Number(enabledAccountRows[0]?.enabled_count || 0) > 0,
    );

    return {
      settings,
      paymentsConfig: {
        configured: paymentsAvailable,
        provider: "bank_transfer" as const,
      },
      metrics: {
        readers: users.length,
        totalReaders: users.length,
        totalRegisteredReaders: users.length,
        activeOnlineReaders,
        scheduledOnlineReaders,
        paidOnlineReaders,
        complimentaryOnlineReaders,
        expiringOnlineAccessSoon: 0,
        expiredOnlineAccess,
        revokedOnlineAccess,
        activeMemberships: activeOnlineReaders,
        paidMemberships: paidOnlineReaders,
        complimentaryMemberships: complimentaryOnlineReaders,
        expiredMemberships: expiredOnlineAccess,
        digitalEditionsSold: digitalRows.filter((p) => String(p.status) === "succeeded").length,
        pendingDigitalPurchases: digitalRows.filter((p) => ["pending", "verifying_transfer"].includes(String(p.status))).length,
        digitalPurchasesCount: digitalRows.length,
        pendingPrintedOrders: printedRows.filter((o) => String(o.fulfillment_status) === "pending").length,
        ordersAwaitingDelivery: printedRows.filter((o) => ["processing", "dispatched"].includes(String(o.fulfillment_status))).length,
        deliveredOrders: printedRows.filter((o) => String(o.fulfillment_status) === "delivered").length,
        printedOrdersTotal: printedRows.length,
        printedOrdersCount: printedRows.length,
        printedBooksCopiesOrdered: printedRows.reduce((acc, o) => acc + Number(o.quantity || 0), 0),
        totalDevotionals: devotionals.length,
        publishedDevotionals: published,
        approvedDevotionals: approvedReadings,
        published,
        drafts,
        approvedReadings,
        approvedUnpublishedReadings,
        pendingReviewReadings,
        needsRevisionReadings,
        missingDevotionalDates: Math.max(0, 365 - devotionals.length),
        completions: Number(completionCountRow[0]?.total || 0),
        bookmarks: Number(bookmarkCountRow[0]?.total || 0),
        subscriptionRevenueKobo: 0,
        digitalRevenueKobo,
        digitalAccessRevenueKobo: digitalRevenueKobo,
        printedBookRevenueKobo,
        totalSalesKobo: verifiedRevenueKobo,
        verifiedRevenueKobo,
        openInquiries: inquiryRows.filter((i) => String(i.status) !== "resolved").length,
        scheduledNotificationsCount: notifCampaigns.filter((c) => String(c.status) === "scheduled").length,
        pendingNotificationCampaignsCount: notifCampaigns.filter((c) => ["queued", "enqueueing"].includes(String(c.status))).length,
        failedNotificationCampaignsCount: 0,
        bulkOrderInquiries: bulkRows.length,
        openBulkOrders: bulkRows.filter((b) => !["completed", "cancelled"].includes(String(b.status))).length,
        activeAlertsCount: 0,
      },
      charts: {
        salesByPeriod: { daily: [], weekly: [], monthly: [] },
        digitalVsPrinted: {
          digitalKobo: digitalRevenueKobo,
          printedKobo: printedBookRevenueKobo,
          digitalCount: digitalRows.filter((p) => String(p.status) === "succeeded").length,
          printedCount: printedRows.filter((o) => String(o.payment_status) === "paid").length,
        },
        registrationsByMonth: [],
        ordersByFulfillmentStatus: [],
      },
      users,
      devotionals,
      themes,
      plans: planRows.map(formatAdminPlan),
      payments: paymentRows.map(formatAdminPayment),
      digitalPurchases: digitalRows.map(formatAdminDigitalPurchase),
      onlineAccessRecords: digitalRows.map(formatAdminDigitalPurchase),
      printedOrders: printedRows.map(formatAdminPrintedOrder),
      bulkOrders: bulkRows.map(formatAdminBulkOrder),
      inquiries: inquiryRows.map(formatAdminInquiry),
      operationalAlerts: [],
      pushStatusSummary: {
        configured: ctx.config.webPush.configured,
        activePushDevicesCount: Number(pushDevicesRow[0]?.total || 0),
        recentEvents: recentNotifEvents.map(formatNotificationEvent),
        campaigns: formattedCampaigns,
      },
      emailStatusSummary: {
        configured: ctx.config.email.configured,
        provider: ctx.config.email.provider,
        domainVerified: ctx.config.email.domainVerified,
        configuration: {
          configured: ctx.config.email.configured,
          provider: ctx.config.email.provider,
          fromAddress: ctx.config.email.from,
          replyToAddress: ctx.config.email.replyTo,
          senderDomain: ctx.config.email.from.includes("@") ? ctx.config.email.from.split("@")[1] : "",
          domainVerified: ctx.config.email.domainVerified,
        },
        quota,
        queue: { queued: Number(qc.queued || 0), sent: Number(qc.sent || 0), failed: Number(qc.failed || 0) },
        counts: {
          pending: Number(qc.pending || 0),
          retrying: Number(qc.retrying || 0),
          sent: Number(qc.sent || 0),
          failed: Number(qc.failed || 0),
          bounced: Number(qc.bounced || 0),
          suppressed: Number(qc.suppressed || 0),
          suppressedReaders: 0,
          pausedCampaigns: 0,
        },
      },
      engagement: [],
      audit,
      recentAudit: recentAuditRows,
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
    return { items: items.map(formatAdminDevotional), total: items.length };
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
    return formatAdminDevotional(row);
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
    const [quota, queueRows, eventRows, campaigns, countRows, suppressedRows] = await Promise.all([
      getEmailQuotaSnapshot(sql, ctx.config),
      sql`SELECT * FROM public.email_queue ORDER BY id DESC LIMIT 50`,
      sql`
        SELECT e.id, e.email_queue_id, e.event_type, e.provider_name, e.provider_event_id,
               e.detail, e.created_at, q.recipient_email, q.template_key
        FROM public.email_delivery_events e
        LEFT JOIN public.email_queue q ON q.id = e.email_queue_id
        ORDER BY e.id DESC
        LIMIT 50
      `,
      sql`SELECT * FROM public.email_campaigns ORDER BY id DESC LIMIT 30`,
      sql`
        SELECT
          COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
          COUNT(*) FILTER (WHERE status = 'retrying')::int AS retrying,
          COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
          COUNT(*) FILTER (WHERE status = 'delivered')::int AS delivered,
          COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
          COUNT(*) FILTER (WHERE status = 'bounced')::int AS bounced,
          COUNT(*) FILTER (WHERE status = 'complained')::int AS complained,
          COUNT(*) FILTER (WHERE status = 'suppressed')::int AS suppressed
        FROM public.email_queue
      `,
      sql`
        SELECT COUNT(*)::int AS total
        FROM public.notification_preferences
        WHERE email_suppressed_at IS NOT NULL
      `,
    ]);
    const c = countRows[0] || {
      pending: 0,
      retrying: 0,
      sent: 0,
      delivered: 0,
      failed: 0,
      bounced: 0,
      complained: 0,
      suppressed: 0,
    };
    const recentQueue = queueRows.map((q) => ({
      id: Number(q.id),
      userId: q.user_id ? Number(q.user_id) : null,
      recipientEmail: String(q.recipient_email || ""),
      recipientName: String(q.recipient_name || ""),
      templateId: String(q.template_key || ""),
      category: (String(q.channel_kind || "").startsWith("optional") ? "optional" : "transactional") as
        | "transactional"
        | "optional",
      subject: String(q.subject || ""),
      status: String(q.status || "pending"),
      attempts: Number(q.attempts || 0),
      maxAttempts: Number(q.max_attempts || 5),
      provider: String(q.provider_name || ""),
      lastError: q.last_error ? String(q.last_error) : null,
      nextAttemptAt: String(q.next_attempt_at || ""),
      sentAt: q.sent_at ? String(q.sent_at) : null,
      createdAt: String(q.created_at || ""),
    }));
    const recentEvents = eventRows.map((ev) => ({
      id: Number(ev.id),
      recipientEmail: String(ev.recipient_email || ""),
      templateId: String(ev.template_key || ""),
      eventType: String(ev.event_type || ""),
      provider: String(ev.provider_name || ""),
      detail: ev.detail ? String(ev.detail) : null,
      createdAt: String(ev.created_at || ""),
    }));
    return {
      configuration: {
        enabled: ctx.config.email.enabled,
        configured: ctx.config.email.configured,
        provider: ctx.config.email.provider,
        from: ctx.config.email.from,
        fromAddress: ctx.config.email.from,
        fromName: ctx.config.email.fromName,
        replyTo: ctx.config.email.replyTo,
        replyToAddress: ctx.config.email.replyTo,
        senderDomain: ctx.config.email.from.includes("@") ? ctx.config.email.from.split("@")[1] : "",
        domainVerified: ctx.config.email.domainVerified,
      },
      counts: {
        pending: Number(c.pending || 0),
        retrying: Number(c.retrying || 0),
        sent: Number(c.sent || 0),
        delivered: Number(c.delivered || 0),
        failed: Number(c.failed || 0),
        bounced: Number(c.bounced || 0),
        complained: Number(c.complained || 0),
        suppressed: Number(c.suppressed || 0),
        suppressedReaders: Number(suppressedRows[0]?.total || 0),
        pausedCampaigns: campaigns.filter((cm) => String(cm.status) === "paused").length,
      },
      quota,
      templates: EMAIL_TEMPLATE_CATALOG,
      recentQueue,
      recentEvents,
      queue: queueRows,
      campaigns,
    };
  });

  router.get("/api/v1/admin/email/templates/preview", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const templateId = (ctx.query.get("templateId") || "welcome") as EmailTemplateId;
    return renderEmailTemplate(
      templateId,
      {
        name: "Preview Reader",
        code: "123456",
        orderNumber: "BLP-20270101-DEMO",
        courierName: "GIG Logistics",
        trackingReference: "GIG-2027-001",
        appUrl: ctx.config.appOrigin,
      },
      ctx.config.appOrigin,
    );
  });

  router.post("/api/v1/admin/email/test", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.write");
    if (!ctx.config.email.enabled || !ctx.config.email.configured) {
      throw new HttpError(
        503,
        "Email delivery is currently disabled or sender domain is not yet verified.",
      );
    }
    const { templateId, recipientEmail } = z
      .object({
        templateId: z.string().trim().min(1),
        recipientEmail: z.email().max(254).optional(),
      })
      .parse(ctx.body);
    const targetEmail = (recipientEmail || admin.email).trim().toLowerCase();
    const [slot] = await sql`
      SELECT * FROM public.reserve_email_quota_slot(
        'transactional',
        ${ctx.config.email.dailyLimit},
        ${ctx.config.email.monthlyLimit},
        ${ctx.config.email.transactionalReserve}
      )
    `;
    if (!slot || !slot.allowed) {
      throw new HttpError(429, String(slot?.reason || "Email sending quota reached."));
    }
    const rendered = renderEmailTemplate(
      templateId as EmailTemplateId,
      {
        name: admin.name,
        code: "123456",
        orderNumber: "BLP-TEST-0001",
        amount: "₦3,500",
        totalAmount: "₦12,500",
        paymentMethod: "Direct Bank Transfer",
        receiptNumber: "BLR-TEST-2027-0001",
        reference: "BLT-TEST-0001 (Sample Only — No Payment Created)",
        expiresAt: "12 months from activation (Sample)",
        appUrl: ctx.config.appOrigin,
      },
      ctx.config.appOrigin,
    );
    const idempotencyKey = `admin-test:${admin.id}:${templateId}:${Date.now()}`;
    const res = await sendViaProvider(ctx.config, {
      to: targetEmail,
      subject: `[Test] ${rendered.subject}`,
      html: rendered.html,
      text: rendered.text,
      idempotencyKey,
    });
    if (!res.ok) {
      await sql`SELECT public.release_email_quota_slot()`;
      throw new HttpError(502, res.error || "Test email delivery failed.");
    }
    const nowIso = new Date().toISOString();
    await sql`
      INSERT INTO public.email_queue (
        admin_id, created_by_admin_id, recipient_email, recipient_name,
        template_key, channel_kind, subject, html_body, text_body,
        status, provider_name, provider_message_id, idempotency_key,
        attempts, sent_at, created_at, updated_at
      ) VALUES (
        ${admin.id}, ${admin.id}, ${targetEmail}, ${admin.name},
        ${templateId}, 'transactional', ${`[Test] ${rendered.subject}`},
        ${rendered.html}, ${rendered.text},
        'sent', ${ctx.config.email.provider}, ${res.providerMessageId}, ${idempotencyKey},
        1, ${nowIso}, ${nowIso}, ${nowIso}
      )
      ON CONFLICT (idempotency_key) DO NOTHING
    `;
    await logAdminAudit(sql, admin, `Sent test email (${templateId})`, "email_test", admin.id);
    return { ok: true, providerMessageId: res.providerMessageId, recipientEmail: targetEmail };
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

  async function collectOpsHealth(ctx: RouteContext) {
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const [sizeRow] = await sql`
      SELECT pg_database_size(current_database())::bigint AS bytes
    `;
    const dbBytes = Number(sizeRow?.bytes || 0);
    const dbMb = Math.round((dbBytes / (1024 * 1024)) * 100) / 100;
    const freeLimitMb = 500;
    const dbUsagePct = Math.round((dbMb / freeLimitMb) * 1000) / 10;
    const dbTierStatus =
      dbUsagePct >= 85 ? "critical" : dbUsagePct >= 70 ? "warning" : "ok";

    const [deliveryStats] = await sql`
      SELECT
        count(*) FILTER (WHERE status = 'failed' AND delivered_at >= ${since24h})::int AS failed_24h,
        count(*) FILTER (WHERE status = 'sent' AND delivered_at >= ${since24h})::int AS sent_24h,
        count(*) FILTER (WHERE status = 'expired' AND delivered_at >= ${since24h})::int AS expired_24h,
        max(delivered_at) AS last_delivery_at
      FROM public.notification_deliveries
    `;
    const [campaignStats] = await sql`
      SELECT
        count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled_campaigns,
        count(*) FILTER (WHERE status IN ('enqueueing', 'sending'))::int AS active_campaigns
      FROM public.admin_notification_campaigns
    `;
    const [subStats] = await sql`
      SELECT count(*)::int AS active_subscriptions
      FROM public.push_subscriptions
      WHERE status = 'active'
    `;
    const [backupSetting] = await sql`
      SELECT value FROM public.settings WHERE key = 'last_verified_backup_at' LIMIT 1
    `;

    let cronLastRun: { status: string; endTime: string | null } | null = null;
    try {
      const [cronRow] = await sql`
        SELECT status, end_time
        FROM cron.job_run_details
        ORDER BY start_time DESC
        LIMIT 1
      `;
      if (cronRow) {
        cronLastRun = {
          status: String(cronRow.status || "unknown"),
          endTime: cronRow.end_time ? new Date(cronRow.end_time).toISOString() : null,
        };
      }
    } catch {
      // cron schema may not be readable in all environments
    }

    const lastBackupAt = backupSetting?.value ? String(backupSetting.value) : null;
    const backupAgeHours = lastBackupAt
      ? Math.round(((Date.now() - Date.parse(lastBackupAt)) / 3600000) * 10) / 10
      : null;
    const backupStatus =
      backupAgeHours === null
        ? "not_recorded"
        : backupAgeHours > 26
          ? "stale"
          : "fresh";

    return {
      ok: true,
      requestId: ctx.requestId,
      timestamp: new Date().toISOString(),
      database: {
        status: "ok",
        sizeBytes: dbBytes,
        sizeMb: dbMb,
        freeTierLimitMb: freeLimitMb,
        usagePercent: dbUsagePct,
        thresholdStatus: dbTierStatus,
      },
      notifications: {
        scheduledCampaigns: Number(campaignStats?.scheduled_campaigns || 0),
        activeCampaigns: Number(campaignStats?.active_campaigns || 0),
        failedDeliveries24h: Number(deliveryStats?.failed_24h || 0),
        sentDeliveries24h: Number(deliveryStats?.sent_24h || 0),
        expiredDeliveries24h: Number(deliveryStats?.expired_24h || 0),
        activePushSubscriptions: Number(subStats?.active_subscriptions || 0),
        lastDeliveryAt: deliveryStats?.last_delivery_at || null,
        schedulerLastRun: cronLastRun,
      },
      backups: {
        lastVerifiedBackupAt: lastBackupAt,
        ageHours: backupAgeHours,
        status: backupStatus,
        targetRpoHours: 24,
        targetRtoHours: 4,
      },
      freeTierPolicy: {
        autoUpgradeDisabled: true,
        bankTransferEnabled: Boolean(
          (await getAppSettings(sql)).bankTransferEnabled &&
            Number(
              (
                await sql`
                  SELECT COUNT(*)::int AS enabled_count
                  FROM public.bank_accounts
                  WHERE enabled = true AND currency = 'NGN'
                `
              )[0]?.enabled_count || 0,
            ) > 0,
        ),
        emailDeliveryEnabled: ctx.config.email.configured,
        thresholds: {
          supabaseDbWarningPercent: 70,
          supabaseDbCriticalPercent: 85,
          supabaseEdgeInvocationsMonthlyLimit: 500000,
          cloudflareFunctionsDailyLimit: 100000,
        },
      },
    };
  }

  // Authenticated operational health & free-tier resource usage endpoint (MFA-verified admin).
  router.get("/api/v1/admin/ops/health", async (ctx) => {
    requireAdminPermission(ctx, "audit.read");
    return collectOpsHealth(ctx);
  });

  // Automated monitor ops endpoint — strictly protected by dedicated read-only X-Monitor-Secret
  // (separate from balanced_life_worker_secret so monitoring credentials can never invoke workers).
  router.get("/api/v1/ops/health", async (ctx) => {
    const supplied = (ctx.req.headers.get("x-monitor-secret") || "").trim();
    if (!supplied) {
      throw new HttpError(401, "Unauthorized operational health probe.");
    }
    let authorized = Boolean(
      ctx.config.opsMonitorSecret &&
        safeEqualStrings(supplied, ctx.config.opsMonitorSecret),
    );
    if (!authorized) {
      try {
        const [vaultRow] = await sql`
          SELECT decrypted_secret
          FROM vault.decrypted_secrets
          WHERE name = 'balanced_life_ops_monitor_secret'
          ORDER BY created_at DESC
          LIMIT 1
        `;
        const vaultSecret = vaultRow?.decrypted_secret
          ? String(vaultRow.decrypted_secret).trim()
          : "";
        if (vaultSecret && safeEqualStrings(supplied, vaultSecret)) {
          authorized = true;
        }
      } catch {
        // Vault unavailable
      }
    }
    if (!authorized) {
      throw new HttpError(401, "Unauthorized operational health probe.");
    }
    return collectOpsHealth(ctx);
  });
}

