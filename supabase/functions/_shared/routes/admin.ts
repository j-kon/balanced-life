import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError, type RouteContext } from "../http.ts";
import {
  ADMIN_ROLES,
  assertStrongAdminPassword,
  logAdminAudit,
  requireAdmin,
  requireAdminPermission,
  requireOwner,
  requireRecentPasswordConfirmation,
  toPublicAdmin,
} from "../auth.ts";
import { getAppSettings, updateAppSettings } from "../settings.ts";
import { hashPassword, newToken, safeEqualStrings, tokenHash } from "../crypto.ts";
import {
  EMAIL_TEMPLATE_CATALOG,
  enqueueEmail,
  getEmailQuotaSnapshot,
  renderEmailTemplate,
  sendViaProvider,
  type EmailTemplateId,
} from "../email.ts";
import { computeEntitlementWindow } from "../access.ts";
import { registerAdminExtendedRoutes } from "./adminExtended.ts";
import {
  deriveDeviceLabel,
  formatCampaignSummary,
  formatNotificationEvent,
  sendAdminTestPushNotification,
  validatePushEndpointUrl,
  validatePushKeys,
} from "../notifications.ts";
import { formatBankAccount, formatBankTransferPayment } from "../bankTransfers.ts";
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
      bankTransferRows,
      bankAccountRows,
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
      sql`SELECT * FROM public.bank_transfer_payments ORDER BY id DESC LIMIT 200`,
      sql`SELECT * FROM public.bank_accounts ORDER BY id ASC`,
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

    const verifiedRevenueByCurrency = { NGN: printedBookRevenueKobo, USD: 0, GBP: 0 };
    for (const dp of digitalRows) {
      if (String(dp.status) !== "succeeded") continue;
      const cur = String(dp.currency || "NGN").toUpperCase();
      const amt = Number(dp.amount_kobo || 0);
      if (cur === "USD") verifiedRevenueByCurrency.USD += amt;
      else if (cur === "GBP") verifiedRevenueByCurrency.GBP += amt;
      else verifiedRevenueByCurrency.NGN += amt;
    }
    const digitalRevenueKobo = Math.max(0, verifiedRevenueByCurrency.NGN - printedBookRevenueKobo);
    const verifiedRevenueKobo = verifiedRevenueByCurrency.NGN;

    const bankAccountMap = new Map<number, Record<string, unknown>>();
    for (const ba of bankAccountRows) {
      bankAccountMap.set(Number(ba.id), ba);
    }
    const PENDING_BT_STATUSES = new Set([
      "submitted",
      "under_verification",
      "partial_payment",
      "overpayment_review",
      "clarification_requested",
      "manual_reconciliation",
    ]);
    const todayPrefix = nowIso.slice(0, 10);
    const formattedBankTransfers = bankTransferRows.map((row) =>
      formatBankTransferPayment(
        row,
        bankAccountMap.get(Number(row.bank_account_id)) ?? null,
        settings,
      ),
    );
    const pendingPayments = formattedBankTransfers.filter((p) =>
      PENDING_BT_STATUSES.has(String(p.status)),
    );
    const paymentsVerifiedToday = bankTransferRows.filter(
      (r) =>
        ["verified", "access_activated"].includes(String(r.status)) &&
        String(r.verified_at || "").startsWith(todayPrefix),
    ).length;
    const recentPaymentActivity = formattedBankTransfers.slice(0, 15);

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
      adminId: a.admin_id ? Number(a.admin_id) : null,
      adminName: String(a.actor_name || ""),
      actorName: String(a.actor_name || ""),
      actorEmail: String(a.actor_email || ""),
      actorRole: String(a.actor_role || ""),
      entityType: String(a.entity_type || "system"),
      entityId: String(a.entity_id || ""),
      action: String(a.action || ""),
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
        pendingDigitalPurchases: Math.max(
          pendingPayments.length,
          digitalRows.filter((p) => ["pending", "verifying_transfer"].includes(String(p.status))).length,
        ),
        paymentsAwaitingVerification: pendingPayments.length,
        paymentsVerifiedToday,
        verifiedRevenueByCurrency,
        digitalPurchasesCount: digitalRows.length,
        pendingPrintedOrders: printedRows.filter((o) =>
          ["new", "awaiting_delivery_quotation", "awaiting_payment", "processing"].includes(
            String(o.fulfillment_status),
          ),
        ).length,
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
      pendingPayments,
      recentPaymentActivity,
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

  const ROLE_LABELS: Record<string, string> = {
    owner: "Owner",
    finance_manager: "Finance Manager",
    content_editor: "Content Editor",
    orders_manager: "Orders Manager",
  };
  const NON_OWNER_ROLES = ["content_editor", "orders_manager", "finance_manager"] as const;

  router.get("/api/v1/admin/staff", async (ctx) => {
    requireOwner(ctx);
    const nowIso = new Date().toISOString();
    const [rows, sessionCounts, invitations, transfers] = await Promise.all([
      sql`SELECT * FROM public.admin_users ORDER BY id ASC`,
      sql`
        SELECT admin_id, COUNT(*)::int AS active_sessions
        FROM public.admin_sessions
        WHERE expires_at > ${nowIso}
        GROUP BY admin_id
      `,
      sql`SELECT * FROM public.admin_invitations ORDER BY id DESC LIMIT 50`,
      sql`
        SELECT t.*,
               f.name AS from_name, f.email AS from_email,
               to_a.name AS to_name, to_a.email AS to_email, to_a.role AS to_role
        FROM public.admin_ownership_transfers t
        INNER JOIN public.admin_users f ON f.id = t.from_owner_admin_id
        INNER JOIN public.admin_users to_a ON to_a.id = t.to_admin_id
        WHERE t.status = 'pending' AND t.expires_at > ${nowIso}
        ORDER BY t.id DESC
        LIMIT 1
      `,
    ]);
    const sessMap = new Map<number, number>();
    for (const sc of sessionCounts) {
      sessMap.set(Number(sc.admin_id), Number(sc.active_sessions || 0));
    }
    const staff = rows.map((r) => ({
      ...toPublicAdmin(r, false),
      activeSessionsCount: sessMap.get(Number(r.id)) || 0,
      mfaVerifiedAt: r.mfa_verified_at ? String(r.mfa_verified_at) : null,
      lastLoginAt: r.last_login_at ? String(r.last_login_at) : null,
      createdAt: String(r.created_at || ""),
    }));
    const pendingTransfer = transfers[0]
      ? {
          id: Number(transfers[0].id),
          fromOwnerAdminId: Number(transfers[0].from_owner_admin_id),
          fromOwnerName: String(transfers[0].from_name || ""),
          fromOwnerEmail: String(transfers[0].from_email || ""),
          toAdminId: Number(transfers[0].to_admin_id),
          toAdminName: String(transfers[0].to_name || ""),
          toAdminEmail: String(transfers[0].to_email || ""),
          previousOwnerNewRole: String(transfers[0].previous_owner_new_role),
          status: String(transfers[0].status),
          expiresAt: String(transfers[0].expires_at),
          createdAt: String(transfers[0].created_at),
        }
      : null;
    return {
      staff,
      items: staff,
      invitations: invitations.map((inv) => ({
        id: Number(inv.id),
        email: String(inv.email),
        name: String(inv.name || ""),
        role: String(inv.role),
        status:
          inv.status === "pending" && String(inv.expires_at) <= nowIso
            ? "expired"
            : String(inv.status),
        expiresAt: String(inv.expires_at),
        acceptedAt: inv.accepted_at ? String(inv.accepted_at) : null,
        revokedAt: inv.revoked_at ? String(inv.revoked_at) : null,
        createdAt: String(inv.created_at),
      })),
      ownershipTransfer: pendingTransfer,
      pendingLegacyAdmins: [],
    };
  });

  router.post("/api/v1/admin/staff/invite", async (ctx) => {
    const owner = requireOwner(ctx);
    const data = z
      .object({
        name: z.string().trim().min(2).max(100),
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        role: z.enum(NON_OWNER_ROLES),
        currentPassword: z.string().max(128).optional(),
      })
      .parse(ctx.body);
    await requireRecentPasswordConfirmation(sql, ctx, data.currentPassword);

    const [existingAdmin] = await sql`SELECT id FROM public.admin_users WHERE lower(email) = ${data.email} LIMIT 1`;
    if (existingAdmin) {
      throw new HttpError(409, "An administrator account with this email already exists.");
    }
    const [existingReader] = await sql`SELECT id FROM public.users WHERE lower(email) = ${data.email} LIMIT 1`;
    if (existingReader) {
      throw new HttpError(409, "This email is already registered as a reader account. Use a dedicated administrator email.");
    }

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 48 * 3600_000).toISOString();
    const rawToken = newToken(32);

    const invitation = await sql.begin(async (tx) => {
      await tx`
        UPDATE public.admin_invitations
        SET status = 'revoked', revoked_at = ${nowIso}
        WHERE lower(email) = ${data.email} AND status = 'pending'
      `;
      const [created] = await tx`
        INSERT INTO public.admin_invitations (
          email, name, role, token_hash, invited_by_admin_id, status, expires_at, created_at
        ) VALUES (
          ${data.email}, ${data.name}, ${data.role}, ${tokenHash(rawToken)}, ${owner.id}, 'pending', ${expiresAt}, ${nowIso}
        )
        RETURNING *
      `;
      return created;
    });

    const inviteUrl = `${ctx.config.adminOrigin.replace(/\/$/, "")}/accept-invite?token=${encodeURIComponent(rawToken)}`;
    const rendered = renderEmailTemplate(
      "admin_invite",
      {
        name: data.name,
        email: data.email,
        inviterName: owner.name,
        role: data.role,
        roleLabel: ROLE_LABELS[data.role] || data.role,
        inviteUrl,
        expiresAt: expiresAt.slice(0, 16).replace("T", " ") + " UTC",
      },
      ctx.config.adminOrigin,
    );
    let emailStatus: "queued" | "failed" = "queued";
    try {
      await enqueueEmail(sql, {
        createdByAdminId: owner.id,
        recipientEmail: data.email,
        recipientName: data.name,
        templateKey: "admin_invite",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `admin-invite:${Number(invitation.id)}`,
      });
    } catch {
      emailStatus = "failed";
    }

    await logAdminAudit(
      sql,
      owner,
      `Invited ${data.email} as ${ROLE_LABELS[data.role] || data.role}`,
      "admin_invitation",
      Number(invitation.id),
    );
    return {
      invitation: {
        id: Number(invitation.id),
        email: String(invitation.email),
        name: String(invitation.name),
        role: String(invitation.role),
        status: String(invitation.status),
        expiresAt: String(invitation.expires_at),
        createdAt: String(invitation.created_at),
      },
      inviteUrl,
      emailStatus,
    };
  });

  router.delete("/api/v1/admin/staff/invitations/:id", async (ctx) => {
    const owner = requireOwner(ctx);
    const invId = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.admin_invitations
      SET status = 'revoked', revoked_at = ${nowIso}
      WHERE id = ${invId} AND status = 'pending'
      RETURNING id, email
    `;
    if (!updated) throw new HttpError(404, "Pending invitation not found.");
    await logAdminAudit(sql, owner, `Revoked administrator invitation for ${String(updated.email)}`, "admin_invitation", invId);
    return { ok: true };
  });

  router.post("/api/v1/admin/staff", async (ctx) => {
    const owner = requireOwner(ctx);
    const data = z
      .object({
        name: z.string().trim().min(2).max(100),
        email: z.email().max(254).transform((v) => v.toLowerCase()),
        password: z.string().min(12).max(128),
        role: z.enum(NON_OWNER_ROLES),
        currentPassword: z.string().max(128).optional(),
      })
      .parse(ctx.body);
    await requireRecentPasswordConfirmation(sql, ctx, data.currentPassword);
    assertStrongAdminPassword(data.password);
    const [existingAdmin] = await sql`SELECT id FROM public.admin_users WHERE lower(email) = ${data.email} LIMIT 1`;
    if (existingAdmin) {
      throw new HttpError(409, "An administrator account with this email already exists.");
    }
    const [existingReader] = await sql`SELECT id FROM public.users WHERE lower(email) = ${data.email} LIMIT 1`;
    if (existingReader) {
      throw new HttpError(409, "This email belongs to a reader account. Use a separate administrator email.");
    }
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
    await logAdminAudit(sql, owner, `Created staff administrator ${data.email} (${data.role})`, "admin_user", Number(created.id));
    return { staff: toPublicAdmin(created, false) };
  });

  router.delete("/api/v1/admin/staff/:id", async (ctx) => {
    const owner = requireOwner(ctx);
    const staffId = z.coerce.number().int().positive().parse(ctx.params.id);
    const body = z
      .object({ currentPassword: z.string().max(128).optional() })
      .parse(ctx.body || {});
    await requireRecentPasswordConfirmation(sql, ctx, body.currentPassword);
    if (staffId === owner.id) {
      throw new HttpError(400, "You cannot remove your own administrator account.");
    }
    const removed = await sql.begin(async (tx) => {
      const [target] = await tx`SELECT * FROM public.admin_users WHERE id = ${staffId} FOR UPDATE`;
      if (!target) throw new HttpError(404, "Administrator not found.");
      if (String(target.role) === "owner") {
        const [ownersCount] = await tx`
          SELECT COUNT(*)::int AS cnt FROM public.admin_users WHERE role = 'owner' AND status = 'active'
        `;
        if (Number(ownersCount?.cnt || 0) <= 1) {
          throw new HttpError(400, "Cannot remove the last active owner. Transfer ownership first.");
        }
        throw new HttpError(400, "Owner accounts cannot be removed directly. Transfer ownership first.");
      }
      await tx`DELETE FROM public.admin_sessions WHERE admin_id = ${staffId}`;
      await tx`DELETE FROM public.admin_push_subscriptions WHERE admin_id = ${staffId}`;
      await tx`DELETE FROM public.admin_users WHERE id = ${staffId}`;
      return target;
    });
    await logAdminAudit(sql, owner, `Removed administrator ${String(removed.email)} (${String(removed.role)})`, "admin_user", staffId);
    return { ok: true };
  });

  router.delete("/api/v1/admin/staff/:id/sessions", async (ctx) => {
    const owner = requireOwner(ctx);
    const staffId = z.coerce.number().int().positive().parse(ctx.params.id);
    await sql`DELETE FROM public.admin_sessions WHERE admin_id = ${staffId}`;
    await logAdminAudit(sql, owner, `Revoked all sessions for staff #${staffId}`, "admin_user", staffId);
    return { ok: true, id: newToken(4) };
  });

  // --- Phase 5: Ownership Transfer Workflow ---
  router.get("/api/v1/admin/ownership-transfer", async (ctx) => {
    const admin = requireAdmin(ctx);
    const nowIso = new Date().toISOString();
    const rows = await sql`
      SELECT t.*,
             f.name AS from_name, f.email AS from_email,
             to_a.name AS to_name, to_a.email AS to_email
      FROM public.admin_ownership_transfers t
      INNER JOIN public.admin_users f ON f.id = t.from_owner_admin_id
      INNER JOIN public.admin_users to_a ON to_a.id = t.to_admin_id
      WHERE t.status = 'pending'
        AND t.expires_at > ${nowIso}
        AND (t.from_owner_admin_id = ${admin.id} OR t.to_admin_id = ${admin.id})
      ORDER BY t.id DESC
      LIMIT 1
    `;
    const t = rows[0];
    if (!t) return { transfer: null };
    return {
      transfer: {
        id: Number(t.id),
        fromOwnerAdminId: Number(t.from_owner_admin_id),
        fromOwnerName: String(t.from_name || ""),
        fromOwnerEmail: String(t.from_email || ""),
        toAdminId: Number(t.to_admin_id),
        toAdminName: String(t.to_name || ""),
        toAdminEmail: String(t.to_email || ""),
        previousOwnerNewRole: String(t.previous_owner_new_role),
        status: String(t.status),
        expiresAt: String(t.expires_at),
        createdAt: String(t.created_at),
        isRecipient: Number(t.to_admin_id) === admin.id,
        isInitiator: Number(t.from_owner_admin_id) === admin.id,
      },
    };
  });

  router.post("/api/v1/admin/ownership-transfer/initiate", async (ctx) => {
    const owner = requireOwner(ctx);
    const data = z
      .object({
        targetAdminId: z.coerce.number().int().positive(),
        previousOwnerNewRole: z.enum(NON_OWNER_ROLES),
        currentPassword: z.string().min(1).max(128),
      })
      .parse(ctx.body);
    await requireRecentPasswordConfirmation(sql, ctx, data.currentPassword, {
      requireExplicitPassword: true,
    });
    if (data.targetAdminId === owner.id) {
      throw new HttpError(400, "Select a different active administrator as the new owner.");
    }

    const nowIso = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 24 * 3600_000).toISOString();
    const rawToken = newToken(32);

    const { transfer, target } = await sql.begin(async (tx) => {
      // Expire stale pending transfers first
      await tx`
        UPDATE public.admin_ownership_transfers
        SET status = 'expired'
        WHERE status = 'pending' AND expires_at <= ${nowIso}
      `;
      const [existingPending] = await tx`
        SELECT id FROM public.admin_ownership_transfers WHERE status = 'pending' LIMIT 1
      `;
      if (existingPending) {
        throw new HttpError(409, "An ownership transfer request is already pending. Cancel it before starting a new one.");
      }
      const [tgt] = await tx`
        SELECT * FROM public.admin_users WHERE id = ${data.targetAdminId} FOR UPDATE
      `;
      if (!tgt) throw new HttpError(404, "Target administrator not found.");
      if (String(tgt.status) !== "active") {
        throw new HttpError(400, "Target administrator must be active to receive ownership.");
      }
      if (String(tgt.role) === "owner") {
        throw new HttpError(400, "Target administrator already holds the owner role.");
      }
      const [created] = await tx`
        INSERT INTO public.admin_ownership_transfers (
          from_owner_admin_id, to_admin_id, previous_owner_new_role,
          token_hash, status, expires_at, created_at
        ) VALUES (
          ${owner.id}, ${data.targetAdminId}, ${data.previousOwnerNewRole},
          ${tokenHash(rawToken)}, 'pending', ${expiresAt}, ${nowIso}
        )
        RETURNING *
      `;
      await tx`
        INSERT INTO public.admin_notifications (
          admin_id, required_permission, category, title, body, action_url, entity_type, entity_id, created_at
        ) VALUES (
          ${data.targetAdminId}, 'overview.read', 'ownership_transfer',
          'Ownership transfer request awaiting your acceptance',
          ${`${owner.name} has nominated you to become the new Owner of The Balanced Life Admin Portal.`},
          '/team', 'admin_ownership_transfer', ${String(created.id)}, ${nowIso}
        )
      `;
      return { transfer: created, target: tgt };
    });

    const rendered = renderEmailTemplate(
      "ownership_transfer_invite",
      {
        name: String(target.name || "Administrator"),
        fromOwnerName: owner.name,
        previousOwnerNewRole: data.previousOwnerNewRole,
        previousOwnerNewRoleLabel: ROLE_LABELS[data.previousOwnerNewRole] || data.previousOwnerNewRole,
        expiresAt: expiresAt.slice(0, 16).replace("T", " ") + " UTC",
        actionUrl: `${ctx.config.adminOrigin.replace(/\/$/, "")}/team`,
      },
      ctx.config.adminOrigin,
    );
    try {
      await enqueueEmail(sql, {
        adminId: Number(target.id),
        createdByAdminId: owner.id,
        recipientEmail: String(target.email),
        recipientName: String(target.name || ""),
        templateKey: "ownership_transfer_invite",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `ownership-transfer-invite:${Number(transfer.id)}`,
      });
    } catch {
      // Do not fail transfer initiation on email outage
    }

    await logAdminAudit(
      sql,
      owner,
      `Initiated ownership transfer to ${String(target.email)} (previous owner new role: ${data.previousOwnerNewRole})`,
      "admin_ownership_transfer",
      Number(transfer.id),
    );
    return {
      transfer: {
        id: Number(transfer.id),
        fromOwnerAdminId: owner.id,
        toAdminId: Number(target.id),
        toAdminName: String(target.name || ""),
        toAdminEmail: String(target.email || ""),
        previousOwnerNewRole: data.previousOwnerNewRole,
        status: "pending",
        expiresAt,
      },
    };
  });

  router.post("/api/v1/admin/ownership-transfer/:id/cancel", async (ctx) => {
    const owner = requireOwner(ctx);
    const transferId = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.admin_ownership_transfers
      SET status = 'cancelled', cancelled_at = ${nowIso}
      WHERE id = ${transferId} AND from_owner_admin_id = ${owner.id} AND status = 'pending'
      RETURNING id
    `;
    if (!updated) throw new HttpError(404, "Pending ownership transfer not found.");
    await logAdminAudit(sql, owner, `Cancelled pending ownership transfer #${transferId}`, "admin_ownership_transfer", transferId);
    return { ok: true };
  });

  router.post("/api/v1/admin/ownership-transfer/:id/decline", async (ctx) => {
    const admin = requireAdmin(ctx);
    const transferId = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.admin_ownership_transfers
      SET status = 'declined', cancelled_at = ${nowIso}
      WHERE id = ${transferId} AND to_admin_id = ${admin.id} AND status = 'pending'
      RETURNING id
    `;
    if (!updated) throw new HttpError(404, "Pending ownership transfer not found for your account.");
    await logAdminAudit(sql, admin, `Declined ownership transfer #${transferId}`, "admin_ownership_transfer", transferId);
    return { ok: true };
  });

  router.post("/api/v1/admin/ownership-transfer/:id/accept", async (ctx) => {
    const recipient = requireAdmin(ctx);
    const transferId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({ currentPassword: z.string().min(1).max(128) })
      .parse(ctx.body);
    await requireRecentPasswordConfirmation(sql, ctx, data.currentPassword, {
      requireExplicitPassword: true,
    });
    const nowIso = new Date().toISOString();

    const completed = await sql.begin(async (tx) => {
      const [transfer] = await tx`
        SELECT * FROM public.admin_ownership_transfers
        WHERE id = ${transferId}
        FOR UPDATE
      `;
      if (!transfer || String(transfer.status) !== "pending" || String(transfer.expires_at) <= nowIso) {
        throw new HttpError(400, "This ownership transfer request is no longer pending or has expired.");
      }
      if (Number(transfer.to_admin_id) !== recipient.id) {
        throw new HttpError(403, "Only the nominated administrator can accept this ownership transfer.");
      }

      const fromId = Number(transfer.from_owner_admin_id);
      const toId = Number(transfer.to_admin_id);
      const prevNewRole = String(transfer.previous_owner_new_role);

      const [fromRow] = await tx`SELECT * FROM public.admin_users WHERE id = ${fromId} FOR UPDATE`;
      const [toRow] = await tx`SELECT * FROM public.admin_users WHERE id = ${toId} FOR UPDATE`;
      if (!fromRow || String(fromRow.role) !== "owner" || String(fromRow.status) !== "active") {
        throw new HttpError(409, "The initiating owner account is no longer an active owner.");
      }
      if (!toRow || String(toRow.status) !== "active") {
        throw new HttpError(409, "Your administrator account must be active to accept ownership.");
      }

      const [promoted] = await tx`
        UPDATE public.admin_users
        SET role = 'owner', updated_at = ${nowIso}
        WHERE id = ${toId}
        RETURNING *
      `;
      const [demoted] = await tx`
        UPDATE public.admin_users
        SET role = ${prevNewRole}, updated_at = ${nowIso}
        WHERE id = ${fromId}
        RETURNING *
      `;

      // Safety invariant: platform must NEVER be left without an active owner
      const [ownersAfter] = await tx`
        SELECT COUNT(*)::int AS cnt FROM public.admin_users WHERE role = 'owner' AND status = 'active'
      `;
      if (Number(ownersAfter?.cnt || 0) < 1) {
        throw new HttpError(500, "Ownership transfer aborted to protect active owner invariant.");
      }

      await tx`
        UPDATE public.admin_ownership_transfers
        SET status = 'accepted', accepted_at = ${nowIso}
        WHERE id = ${transferId}
      `;

      // Invalidate all sessions of outgoing owner & other sessions of incoming owner
      await tx`DELETE FROM public.admin_sessions WHERE admin_id = ${fromId}`;
      if (ctx.adminSessionTokenHash) {
        await tx`
          DELETE FROM public.admin_sessions
          WHERE admin_id = ${toId} AND token_hash <> ${ctx.adminSessionTokenHash}
        `;
      }

      await tx`
        INSERT INTO public.admin_audit_logs (
          admin_id, actor_name, actor_email, actor_role, entity_type, entity_id, action, created_at
        ) VALUES (
          ${toId}, ${String(promoted.name)}, ${String(promoted.email)}, 'owner',
          'admin_ownership_transfer', ${String(transferId)},
          ${`Completed atomic ownership transfer from ${String(demoted.email)} (now ${prevNewRole}) to ${String(promoted.email)}`},
          ${nowIso}
        )
      `;

      return { promoted, demoted, prevNewRole };
    });

    // Notify both outgoing and new owner post-commit
    for (const notifyTarget of [completed.promoted, completed.demoted]) {
      try {
        const rendered = renderEmailTemplate(
          "ownership_transfer_completed",
          {
            name: String(notifyTarget.name || "Administrator"),
            newOwnerName: String(completed.promoted.name || ""),
            newOwnerEmail: String(completed.promoted.email || ""),
            previousOwnerEmail: String(completed.demoted.email || ""),
            previousOwnerNewRole: completed.prevNewRole,
            previousOwnerNewRoleLabel: ROLE_LABELS[completed.prevNewRole] || completed.prevNewRole,
            actionUrl: `${ctx.config.adminOrigin.replace(/\/$/, "")}/dashboard`,
          },
          ctx.config.adminOrigin,
        );
        await enqueueEmail(sql, {
          adminId: Number(notifyTarget.id),
          recipientEmail: String(notifyTarget.email),
          recipientName: String(notifyTarget.name || ""),
          templateKey: "ownership_transfer_completed",
          channelKind: "transactional",
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: `ownership-transfer-complete:${transferId}:${Number(notifyTarget.id)}`,
        });
      } catch {
        // Non-blocking email notice
      }
    }

    return {
      ok: true,
      admin: toPublicAdmin(completed.promoted, true),
      previousOwnerNewRole: completed.prevNewRole,
    };
  });

  // --- Phase 7 & 8: Admin PWA Push Subscriptions & Admin Notifications ---
  router.get("/api/v1/admin/me/push-public-key", async (ctx) => {
    requireAdmin(ctx);
    return {
      configured: Boolean(ctx.config.webPush.configured && ctx.config.webPush.publicKey),
      publicKey: ctx.config.webPush.publicKey || null,
    };
  });

  router.get("/api/v1/admin/me/push-devices", async (ctx) => {
    const admin = requireAdmin(ctx);
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const rows = await sql`
      SELECT id, endpoint, device_label, payment_alerts_enabled, sound_enabled, vibration_enabled,
             status, failure_count, last_error, last_success_at, created_at, updated_at
      FROM public.admin_push_subscriptions
      WHERE admin_id = ${admin.id} AND status = 'active'
      ORDER BY id DESC
    `;
    const [queueStats] = await sql`
      SELECT
        count(*) FILTER (WHERE status IN ('pending', 'processing'))::int AS pending_count,
        count(*) FILTER (WHERE status = 'sent' AND sent_at >= ${since24h})::int AS sent_24h,
        count(*) FILTER (WHERE status IN ('failed', 'expired') AND updated_at >= ${since24h})::int AS failed_24h
      FROM public.admin_push_jobs
      WHERE admin_id = ${admin.id}
    `;
    return {
      webPush: {
        configured: Boolean(ctx.config.webPush.configured && ctx.config.webPush.publicKey),
        publicKey: ctx.config.webPush.publicKey || null,
      },
      queueStats: {
        pending: Number(queueStats?.pending_count || 0),
        sent24h: Number(queueStats?.sent_24h || 0),
        failed24h: Number(queueStats?.failed_24h || 0),
      },
      devices: rows.map((r) => ({
        id: Number(r.id),
        endpoint: String(r.endpoint),
        deviceLabel: String(r.device_label || "Admin Device"),
        paymentAlertsEnabled: Boolean(r.payment_alerts_enabled),
        soundEnabled: r.sound_enabled !== false,
        vibrationEnabled: r.vibration_enabled !== false,
        status: String(r.status),
        failureCount: Number(r.failure_count || 0),
        lastError: String(r.last_error || ""),
        lastSuccessAt: r.last_success_at ? String(r.last_success_at) : null,
        createdAt: String(r.created_at),
      })),
    };
  });

  router.post("/api/v1/admin/me/push-subscribe", async (ctx) => {
    const admin = requireAdmin(ctx);
    const data = z
      .object({
        endpoint: z.string().min(10).max(2048),
        keys: z.object({ p256dh: z.string().min(16).max(512), auth: z.string().min(8).max(256) }),
        deviceLabel: z.string().trim().max(120).optional(),
        paymentAlertsEnabled: z.boolean().optional().default(true),
        soundEnabled: z.boolean().optional().default(true),
        vibrationEnabled: z.boolean().optional().default(true),
      })
      .parse(ctx.body);
    const safeEndpoint = validatePushEndpointUrl(data.endpoint);
    validatePushKeys(data.keys.p256dh, data.keys.auth);
    const label = deriveDeviceLabel(ctx.userAgent, data.deviceLabel);
    const nowIso = new Date().toISOString();
    const [saved] = await sql`
      INSERT INTO public.admin_push_subscriptions (
        admin_id, endpoint, p256dh_key, auth_key, user_agent, device_label,
        payment_alerts_enabled, sound_enabled, vibration_enabled,
        status, failure_count, last_error, created_at, updated_at
      ) VALUES (
        ${admin.id}, ${safeEndpoint}, ${data.keys.p256dh}, ${data.keys.auth},
        ${ctx.userAgent.slice(0, 240)}, ${label}, ${data.paymentAlertsEnabled},
        ${data.soundEnabled}, ${data.vibrationEnabled},
        'active', 0, '', ${nowIso}, ${nowIso}
      )
      ON CONFLICT (endpoint) DO UPDATE SET
        admin_id = EXCLUDED.admin_id,
        p256dh_key = EXCLUDED.p256dh_key,
        auth_key = EXCLUDED.auth_key,
        user_agent = EXCLUDED.user_agent,
        device_label = EXCLUDED.device_label,
        payment_alerts_enabled = EXCLUDED.payment_alerts_enabled,
        sound_enabled = EXCLUDED.sound_enabled,
        vibration_enabled = EXCLUDED.vibration_enabled,
        status = 'active',
        failure_count = 0,
        last_error = '',
        updated_at = EXCLUDED.updated_at
      RETURNING id, endpoint, device_label, payment_alerts_enabled, sound_enabled, vibration_enabled, status
    `;
    return {
      ok: true,
      device: {
        id: Number(saved.id),
        endpoint: String(saved.endpoint),
        deviceLabel: String(saved.device_label),
        paymentAlertsEnabled: Boolean(saved.payment_alerts_enabled),
        soundEnabled: saved.sound_enabled !== false,
        vibrationEnabled: saved.vibration_enabled !== false,
        status: String(saved.status),
      },
    };
  });

  router.patch("/api/v1/admin/me/push-preferences", async (ctx) => {
    const admin = requireAdmin(ctx);
    const data = z
      .object({
        endpoint: z.string().trim().max(2048).optional(),
        paymentAlertsEnabled: z.boolean().optional(),
        soundEnabled: z.boolean().optional(),
        vibrationEnabled: z.boolean().optional(),
      })
      .parse(ctx.body || {});
    const nowIso = new Date().toISOString();
    if (data.endpoint) {
      await sql`
        UPDATE public.admin_push_subscriptions
        SET payment_alerts_enabled = COALESCE(${data.paymentAlertsEnabled ?? null}, payment_alerts_enabled),
            sound_enabled = COALESCE(${data.soundEnabled ?? null}, sound_enabled),
            vibration_enabled = COALESCE(${data.vibrationEnabled ?? null}, vibration_enabled),
            updated_at = ${nowIso}
        WHERE admin_id = ${admin.id} AND endpoint = ${data.endpoint} AND status = 'active'
      `;
    } else {
      await sql`
        UPDATE public.admin_push_subscriptions
        SET payment_alerts_enabled = COALESCE(${data.paymentAlertsEnabled ?? null}, payment_alerts_enabled),
            sound_enabled = COALESCE(${data.soundEnabled ?? null}, sound_enabled),
            vibration_enabled = COALESCE(${data.vibrationEnabled ?? null}, vibration_enabled),
            updated_at = ${nowIso}
        WHERE admin_id = ${admin.id} AND status = 'active'
      `;
    }
    return { ok: true };
  });

  router.post("/api/v1/admin/me/push-test", async (ctx) => {
    const admin = requireAdmin(ctx);
    const data = z
      .object({
        endpoint: z.string().trim().max(2048).optional(),
      })
      .parse(ctx.body || {});
    const result = await sendAdminTestPushNotification(sql, ctx.config, admin, {
      endpoint: data.endpoint,
    });
    return result;
  });

  router.post("/api/v1/admin/me/push-unsubscribe", async (ctx) => {
    const admin = requireAdmin(ctx);
    const data = z.object({ endpoint: z.string().trim().max(2048).optional() }).parse(ctx.body || {});
    if (data.endpoint) {
      await sql`
        DELETE FROM public.admin_push_subscriptions
        WHERE admin_id = ${admin.id} AND endpoint = ${data.endpoint}
      `;
    } else {
      await sql`DELETE FROM public.admin_push_subscriptions WHERE admin_id = ${admin.id}`;
    }
    return { ok: true };
  });

  router.get("/api/v1/admin/me/notifications", async (ctx) => {
    const admin = requireAdmin(ctx);
    const rows = await sql`
      SELECT * FROM public.admin_notifications
      WHERE (admin_id = ${admin.id} OR admin_id IS NULL)
      ORDER BY id DESC
      LIMIT 30
    `;
    const visible = rows.filter(
      (r) =>
        Number(r.admin_id || 0) === admin.id ||
        admin.permissions.includes(String(r.required_permission || "payments.read") as never),
    );
    return {
      unreadCount: visible.filter((r) => !r.read_at).length,
      items: visible.map((r) => ({
        id: Number(r.id),
        category: String(r.category),
        title: String(r.title),
        body: String(r.body),
        actionUrl: String(r.action_url || "/payments"),
        entityType: String(r.entity_type || ""),
        entityId: String(r.entity_id || ""),
        readAt: r.read_at ? String(r.read_at) : null,
        createdAt: String(r.created_at),
      })),
    };
  });

  router.post("/api/v1/admin/me/notifications/read", async (ctx) => {
    const admin = requireAdmin(ctx);
    const nowIso = new Date().toISOString();
    const data = z.object({ id: z.coerce.number().int().positive().optional() }).parse(ctx.body || {});
    if (data.id) {
      await sql`
        UPDATE public.admin_notifications
        SET read_at = ${nowIso}
        WHERE id = ${data.id} AND (admin_id = ${admin.id} OR admin_id IS NULL)
      `;
    } else {
      await sql`
        UPDATE public.admin_notifications
        SET read_at = ${nowIso}
        WHERE read_at IS NULL AND (admin_id = ${admin.id} OR admin_id IS NULL)
      `;
    }
    return { ok: true };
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

