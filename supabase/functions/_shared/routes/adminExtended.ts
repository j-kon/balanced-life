import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import {
  ADMIN_ROLES,
  GRANTABLE_CUSTOM_PERMISSIONS,
  logAdminAudit,
  requireAdminPermission,
  requireOwner,
  requireRecentPasswordConfirmation,
  toPublicAdmin,
} from "../auth.ts";
import { addCalendarMonths, computeEntitlementWindow } from "../access.ts";
import { newToken } from "../crypto.ts";
import {
  createUnsubscribeToken,
  enqueueEmail,
  getEmailQuotaSnapshot,
  renderEmailTemplate,
} from "../email.ts";
import {
  neutralizeHistoricalPendingEmails,
  runEmailWorkerBatch,
  runNotificationWorkerBatch,
} from "../workers.ts";
import {
  createAndQueueNotificationCampaign,
  evaluateCampaignRecipients,
  formatCampaignSummary,
  runFullNotificationWorkerCycle,
  searchNotificationReaders,
  validateAdminNotificationPayload,
  type ReaderAudienceSegment,
} from "../notifications.ts";
import {
  formatAdminBulkOrder,
  formatAdminDigitalPurchase,
  formatAdminInquiry,
  formatAdminPayment,
  formatAdminPrintedOrder,
} from "../formatters.ts";

const entrySchema = z
  .object({
    date: z.string().regex(/^2027-\d{2}-\d{2}$/, "Use a valid date in 2027 (YYYY-MM-DD)."),
    title: z.string().trim().min(1).max(300),
    theme: z.string().trim().max(300).default(""),
    bibleText: z.string().max(10000).default(""),
    memoryVerse: z.string().max(10000).default(""),
    reflection: z.string().max(30000).default(""),
    thinkAbout: z.string().max(10000).default(""),
    prayer: z.string().max(10000).default(""),
    challenge: z.string().max(10000).default(""),
    sample: z.boolean().default(false),
    published: z.boolean().default(false),
    reviewStatus: z.enum(["pending_review", "needs_revision", "approved"]).default("pending_review"),
    reviewerNotes: z.string().trim().max(2000).default(""),
  })
  .refine(
    (d) =>
      !d.published ||
      [d.bibleText, d.memoryVerse, d.reflection, d.thinkAbout, d.prayer, d.challenge].every(
        (v) => v.trim().length > 0,
      ),
    "All six devotional reading sections are required before publishing.",
  )
  .refine(
    (d) => !d.published || d.reviewStatus === "approved",
    "Entries must be explicitly reviewed and marked Approved before publishing.",
  );

export function registerAdminExtendedRoutes(router: EdgeRouter, sql: SqlClient) {
  // --- 1. Devotional Creation, Editing & Monthly Themes ---
  router.post("/api/v1/admin/devotionals", async (ctx) => {
    const admin = requireAdminPermission(ctx, "devotionals.write");
    const d = entrySchema.parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [created] = await sql`
      INSERT INTO public.devotionals (
        date, title, theme, bible_text, memory_verse, reflection,
        think_about, prayer, challenge, sample, published,
        review_status, reviewer_notes, reviewed_at, created_at, updated_at
      ) VALUES (
        ${d.date}, ${d.title}, ${d.theme}, ${d.bibleText}, ${d.memoryVerse}, ${d.reflection},
        ${d.thinkAbout}, ${d.prayer}, ${d.challenge}, ${d.sample}, ${d.published},
        ${d.reviewStatus}, ${d.reviewerNotes}, ${d.reviewStatus === "approved" ? nowIso : null},
        ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    await logAdminAudit(sql, admin, `Created devotional for ${d.date}`, "devotional", Number(created.id));
    return created;
  });

  router.put("/api/v1/admin/devotionals/:id", async (ctx) => {
    const admin = requireAdminPermission(ctx, "devotionals.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const d = entrySchema.parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.devotionals
      SET date = ${d.date},
          title = ${d.title},
          theme = ${d.theme},
          bible_text = ${d.bibleText},
          memory_verse = ${d.memoryVerse},
          reflection = ${d.reflection},
          think_about = ${d.thinkAbout},
          prayer = ${d.prayer},
          challenge = ${d.challenge},
          sample = ${d.sample},
          published = ${d.published},
          review_status = ${d.reviewStatus},
          reviewer_notes = ${d.reviewerNotes},
          reviewed_at = CASE WHEN ${d.reviewStatus} = 'approved' THEN COALESCE(reviewed_at, ${nowIso}) ELSE reviewed_at END,
          updated_at = ${nowIso}
      WHERE id = ${id}
      RETURNING *
    `;
    if (!updated) throw new HttpError(404, "Devotional entry not found.");
    await logAdminAudit(sql, admin, `Updated devotional #${id} (${d.date})`, "devotional", id);
    return updated;
  });

  router.put("/api/v1/admin/themes/:month", async (ctx) => {
    const admin = requireAdminPermission(ctx, "devotionals.write");
    const month = z.coerce.number().int().min(1).max(12).parse(ctx.params.month);
    const data = z.object({
      title: z.string().trim().min(1).max(300),
      description: z.string().trim().max(1000).default(""),
    }).parse(ctx.body);
    const [updated] = await sql`
      INSERT INTO public.monthly_themes (month, title, description)
      VALUES (${month}, ${data.title}, ${data.description})
      ON CONFLICT (month) DO UPDATE
      SET title = EXCLUDED.title, description = EXCLUDED.description
      RETURNING *
    `;
    await logAdminAudit(sql, admin, `Updated monthly theme for month ${month}`, "monthly_theme", month);
    return updated;
  });

  // --- 2. Reader Suspension, Online Access Grant/Revoke & Legacy Plans ---
  router.patch("/api/v1/admin/users/:id/status", async (ctx) => {
    const admin = requireAdminPermission(ctx, "readers.write");
    const userId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      status: z.enum(["active", "suspended"]),
      reason: z.string().trim().max(500).default(""),
    }).parse(ctx.body);
    const nowIso = new Date().toISOString();
    const updated = await sql.begin(async (tx) => {
      const [row] = await tx`
        UPDATE public.users
        SET status = ${data.status},
            suspended_reason = ${data.status === "suspended" ? data.reason : ""},
            updated_at = ${nowIso}
        WHERE id = ${userId} AND role = 'reader'
        RETURNING id, name, email, status, suspended_reason AS "suspendedReason", updated_at AS "updatedAt"
      `;
      if (!row) throw new HttpError(404, "Reader account not found.");
      if (data.status === "suspended") {
        await tx`DELETE FROM public.sessions WHERE user_id = ${userId}`;
      }
      return row;
    });
    await logAdminAudit(sql, admin, `Set reader #${userId} status to ${data.status}`, "user", userId);
    return { user: updated };
  });

  router.post("/api/v1/admin/users/:id/online-access/grant", async (ctx) => {
    const admin = requireAdminPermission(ctx, "readers.write");
    const userId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      months: z.coerce.number().int().min(1).max(60).default(12),
      startsAt: z.string().trim().max(60).optional(),
      expiresAt: z.string().trim().max(60).optional(),
      reason: z.string().trim().min(2).max(500),
    }).parse(ctx.body);
    const now = new Date();
    const nowIso = now.toISOString();
    const win = computeEntitlementWindow(now, data.months);
    const startsAt = data.startsAt || win.startsAt;
    const expiresAt = data.expiresAt || win.expiresAt;
    const [entitlement] = await sql`
      INSERT INTO public.digital_entitlements (
        user_id, edition_year, access_type, access_scope, status,
        starts_at, expires_at, duration_months, renewal_count,
        legacy_persistent, legacy_review_required,
        granted_by_admin_id, grant_reason, granted_at, updated_at
      ) VALUES (
        ${userId}, 2027, 'complimentary', 'edition_2027', 'active',
        ${startsAt}, ${expiresAt}, ${data.months}, 0,
        false, false, ${admin.id}, ${data.reason}, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    await logAdminAudit(sql, admin, `Granted online access (${data.months}m): ${data.reason}`, "user", userId);
    return { entitlement };
  });

  router.post("/api/v1/admin/users/:id/online-access/revoke", async (ctx) => {
    const admin = requireAdminPermission(ctx, "readers.write");
    const userId = z.coerce.number().int().positive().parse(ctx.params.id);
    const { reason } = z.object({ reason: z.string().trim().min(2).max(500).default("Revoked by administrator") }).parse(ctx.body || {});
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

  router.patch("/api/v1/admin/plans/:id", async (ctx) => {
    const admin = requireAdminPermission(ctx, "settings.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      name: z.string().trim().min(1).max(80),
      amountKobo: z.number().int().min(100).max(100000000),
      active: z.boolean(),
    }).parse(ctx.body);
    const [updated] = await sql`
      UPDATE public.subscription_plans
      SET name = ${data.name}, amount_kobo = ${data.amountKobo}, active = ${data.active}
      WHERE id = ${id}
      RETURNING *
    `;
    if (!updated) throw new HttpError(404, "Plan not found.");
    await logAdminAudit(sql, admin, `Updated legacy plan #${id}`, "plan", id);
    return updated;
  });

  // --- 3. Online Access, Digital Reconciliation, Payments, Printed/Bulk Orders & Inquiries ---
  router.get("/api/v1/admin/online-access", async (ctx) => {
    requireAdminPermission(ctx, "digital_orders.read");
    const [entitlements, purchases] = await Promise.all([
      sql`
        SELECT de.*, u.name AS "userName", u.email AS "userEmail"
        FROM public.digital_entitlements de
        INNER JOIN public.users u ON u.id = de.user_id
        ORDER BY de.id DESC LIMIT 200
      `,
      sql`
        SELECT dp.*, u.name AS "userName", u.email AS "userEmail"
        FROM public.digital_purchases dp
        INNER JOIN public.users u ON u.id = dp.user_id
        ORDER BY dp.id DESC LIMIT 200
      `,
    ]);
    return { entitlements, purchases, items: purchases };
  });

  router.post("/api/v1/admin/digital-purchases/:id/reconcile", async (ctx) => {
    const admin = requireAdminPermission(ctx, "digital_orders.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      action: z.enum(["approve", "reject", "refund", "revoke"]),
      adminNotes: z.string().trim().max(2000).optional(),
    }).parse(ctx.body);
    const nowIso = new Date().toISOString();

    const result = await sql.begin(async (tx) => {
      const [purchase] = await tx`SELECT * FROM public.digital_purchases WHERE id = ${id} FOR UPDATE`;
      if (!purchase) throw new HttpError(404, "Digital purchase not found.");
      if (String(purchase.payment_method) === "bank_transfer") {
        throw new HttpError(
          400,
          "Legacy reconciliation is disabled for bank transfer purchases. Verify or refund bank transfers exclusively through the Direct Bank Transfer Verification Ledger with confirmed bank transaction ID and MFA.",
        );
      }
      if (data.action === "approve") {
        throw new HttpError(
          400,
          "Manual approval via legacy reconciliation is disabled. Paid purchases must settle through verified payment confirmation, or use the separate audited complimentary access grant workflow.",
        );
      }
      const nextStatus =
        data.action === "reject"
          ? "failed"
          : data.action === "refund"
            ? "refunded"
            : "revoked";

      const [updated] = await tx`
        UPDATE public.digital_purchases
        SET status = ${nextStatus},
            admin_notes = COALESCE(${data.adminNotes ?? null}, admin_notes),
            verified_by_admin_id = ${admin.id},
            updated_at = ${nowIso}
        WHERE id = ${id}
        RETURNING *
      `;

      const entitlement = null;
      if (data.action === "refund" || data.action === "revoke") {
        await tx`
          UPDATE public.digital_entitlements
          SET status = ${data.action === "refund" ? "refunded" : "revoked"},
              revoked_at = ${nowIso},
              revoke_reason = ${data.adminNotes || `Admin ${data.action}`},
              updated_at = ${nowIso}
          WHERE purchase_id = ${id}
        `;
      }
      return { purchase: updated, entitlement, replayed: false };
    });

    await logAdminAudit(sql, admin, `Reconciled digital purchase #${id} (${data.action})`, "digital_purchase", id);
    return { ...result, status: result.purchase.status };
  });

  router.get("/api/v1/admin/payments", async (ctx) => {
    requireAdminPermission(ctx, "payments.read");
    const [digital, printed, legacy] = await Promise.all([
      sql`SELECT dp.*, u.name AS user_name, u.email AS user_email FROM public.digital_purchases dp INNER JOIN public.users u ON u.id = dp.user_id ORDER BY dp.id DESC LIMIT 200`,
      sql`SELECT * FROM public.printed_orders WHERE payment_status <> 'pending' ORDER BY id DESC LIMIT 200`,
      sql`SELECT p.*, u.name AS user_name, u.email AS user_email, sp.name AS plan_name FROM public.payments p LEFT JOIN public.users u ON u.id = p.user_id LEFT JOIN public.subscription_plans sp ON sp.id = p.plan_id ORDER BY p.id DESC LIMIT 100`,
    ]);
    const formattedDigital = digital.map(formatAdminDigitalPurchase);
    return {
      digitalPurchases: formattedDigital,
      printedOrders: printed.map(formatAdminPrintedOrder),
      legacyPayments: legacy.map(formatAdminPayment),
      items: formattedDigital,
    };
  });

  router.get("/api/v1/admin/printed-orders/:id", async (ctx) => {
    requireAdminPermission(ctx, "printed_orders.read");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const [order] = await sql`SELECT * FROM public.printed_orders WHERE id = ${id} LIMIT 1`;
    if (!order) throw new HttpError(404, "Printed order not found.");
    const items = await sql`SELECT * FROM public.printed_order_items WHERE order_id = ${id} ORDER BY id ASC`;
    return { order: formatAdminPrintedOrder(order), items };
  });

  router.patch("/api/v1/admin/printed-orders/:id", async (ctx) => {
    const admin = requireAdminPermission(ctx, "printed_orders.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      deliveryFeeKobo: z.coerce.number().int().min(0).max(1000000000).nullable().optional(),
      finalTotalKobo: z.coerce.number().int().min(0).max(1000000000).nullable().optional(),
      paymentStatus: z.enum(["pending", "awaiting_verification", "paid", "failed", "refunded"]).optional(),
      fulfillmentStatus: z.enum(["new", "awaiting_delivery_quotation", "awaiting_payment", "processing", "ready_for_dispatch", "shipped", "delivered", "cancelled"]).optional(),
      dispatchExceptionNote: z.string().trim().max(1000).optional(),
      courierName: z.string().trim().max(120).optional(),
      trackingReference: z.string().trim().max(160).optional(),
      adminNotes: z.string().trim().max(3000).optional(),
    }).parse(ctx.body || {});
    const nowIso = new Date().toISOString();

    const result = await sql.begin(async (tx) => {
      const [existing] = await tx`SELECT * FROM public.printed_orders WHERE id = ${id} FOR UPDATE`;
      if (!existing) throw new HttpError(404, "Printed order not found.");

      const nextPayment = data.paymentStatus ?? String(existing.payment_status);
      const nextFulfillment = data.fulfillmentStatus ?? String(existing.fulfillment_status);
      if (
        String(existing.payment_method) === "bank_transfer" &&
        data.paymentStatus &&
        ["paid", "refunded"].includes(data.paymentStatus) &&
        String(existing.payment_status) !== data.paymentStatus
      ) {
        throw new HttpError(
          400,
          "Bank transfer printed order payments and refunds must be processed exclusively via the Direct Bank Transfer Verification Ledger with MFA.",
        );
      }
      if (["ready_for_dispatch", "shipped", "delivered"].includes(nextFulfillment) && nextPayment !== "paid") {
        throw new HttpError(400, "Printed orders cannot be dispatched before payment is confirmed.");
      }

      const nextFee = data.deliveryFeeKobo !== undefined ? data.deliveryFeeKobo : existing.delivery_fee_kobo;
      const computedTotal =
        data.finalTotalKobo !== undefined
          ? data.finalTotalKobo
          : nextFee !== null
            ? Number(existing.subtotal_kobo) + Number(nextFee)
            : existing.final_total_kobo;
      const nextQuoteStatus =
        data.deliveryFeeKobo !== undefined && data.deliveryFeeKobo !== null && existing.delivery_quote_status === "pending_quote"
          ? "quoted"
          : String(existing.delivery_quote_status);

      const [row] = await tx`
        UPDATE public.printed_orders
        SET delivery_fee_kobo = ${nextFee},
            final_total_kobo = ${computedTotal},
            delivery_quote_status = ${nextQuoteStatus},
            payment_status = ${nextPayment},
            fulfillment_status = ${nextFulfillment},
            dispatch_exception_note = COALESCE(${data.dispatchExceptionNote ?? null}, dispatch_exception_note),
            courier_name = COALESCE(${data.courierName ?? null}, courier_name),
            tracking_reference = COALESCE(${data.trackingReference ?? null}, tracking_reference),
            admin_notes = COALESCE(${data.adminNotes ?? null}, admin_notes),
            verified_by_admin_id = CASE WHEN ${nextPayment} = 'paid' THEN COALESCE(verified_by_admin_id, ${admin.id}) ELSE verified_by_admin_id END,
            paid_at = CASE WHEN ${nextPayment} = 'paid' THEN COALESCE(paid_at, ${nowIso}) ELSE paid_at END,
            shipped_at = CASE WHEN ${nextFulfillment} = 'shipped' THEN COALESCE(shipped_at, ${nowIso}) ELSE shipped_at END,
            delivered_at = CASE WHEN ${nextFulfillment} = 'delivered' THEN COALESCE(delivered_at, ${nowIso}) ELSE delivered_at END,
            cancelled_at = CASE WHEN ${nextFulfillment} = 'cancelled' THEN COALESCE(cancelled_at, ${nowIso}) ELSE cancelled_at END,
            refunded_at = CASE WHEN ${nextPayment} = 'refunded' THEN COALESCE(refunded_at, ${nowIso}) ELSE refunded_at END,
            updated_at = ${nowIso}
        WHERE id = ${id}
        RETURNING *
      `;
      if (nextPayment === "paid") {
        await tx`SELECT public.deduct_printed_book_stock_if_available(${id})`;
      }
      return { existing, updated: row };
    });

    const { existing, updated } = result;
    const fmtNgn = (kobo: unknown) => `₦${Math.round(Number(kobo || 0) / 100).toLocaleString("en-NG")}`;
    const orderUrl = `${ctx.config.appOrigin}/order-printed?order=${encodeURIComponent(String(updated.order_number))}`;

    if (String(existing.delivery_quote_status) === "pending_quote" && String(updated.delivery_quote_status) === "quoted") {
      const rendered = renderEmailTemplate(
        "delivery_quotation_ready",
        {
          name: String(updated.full_name || "Reader"),
          orderNumber: String(updated.order_number),
          subtotal: fmtNgn(updated.subtotal_kobo),
          deliveryFee: fmtNgn(updated.delivery_fee_kobo),
          finalTotal: fmtNgn(updated.final_total_kobo),
          actionUrl: orderUrl,
        },
        ctx.config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: updated.user_id ? Number(updated.user_id) : null,
        recipientEmail: String(updated.email),
        recipientName: String(updated.full_name || ""),
        templateKey: "delivery_quotation_ready",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `printed-quote-ready:${id}:${String(updated.final_total_kobo)}`,
      });
    }

    if (String(existing.payment_status) !== "paid" && String(updated.payment_status) === "paid") {
      const rendered = renderEmailTemplate(
        "printed_payment_confirmed",
        {
          name: String(updated.full_name || "Reader"),
          orderNumber: String(updated.order_number),
          amount: fmtNgn(updated.final_total_kobo ?? updated.subtotal_kobo),
          paymentMethod: String(updated.payment_method || "Verified"),
          actionUrl: orderUrl,
        },
        ctx.config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: updated.user_id ? Number(updated.user_id) : null,
        recipientEmail: String(updated.email),
        recipientName: String(updated.full_name || ""),
        templateKey: "printed_payment_confirmed",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `printed-payment-confirmed:${id}`,
      });
    }

    if (String(existing.fulfillment_status) !== "shipped" && String(updated.fulfillment_status) === "shipped") {
      const rendered = renderEmailTemplate(
        "order_dispatched",
        {
          name: String(updated.full_name || "Reader"),
          orderNumber: String(updated.order_number),
          courierName: String(updated.courier_name || "Assigned Courier"),
          trackingReference: String(updated.tracking_reference || "Pending carrier scan"),
          actionUrl: orderUrl,
        },
        ctx.config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: updated.user_id ? Number(updated.user_id) : null,
        recipientEmail: String(updated.email),
        recipientName: String(updated.full_name || ""),
        templateKey: "order_dispatched",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `printed-dispatched:${id}`,
      });
    }

    if (String(existing.fulfillment_status) !== "delivered" && String(updated.fulfillment_status) === "delivered") {
      const rendered = renderEmailTemplate(
        "order_delivered",
        {
          name: String(updated.full_name || "Reader"),
          orderNumber: String(updated.order_number),
          actionUrl: orderUrl,
        },
        ctx.config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: updated.user_id ? Number(updated.user_id) : null,
        recipientEmail: String(updated.email),
        recipientName: String(updated.full_name || ""),
        templateKey: "order_delivered",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `printed-delivered:${id}`,
      });
    }

    await logAdminAudit(sql, admin, `Updated printed order #${id}`, "printed_order", id);
    return { order: formatAdminPrintedOrder(updated) };
  });

  router.patch("/api/v1/admin/bulk-orders/:id", async (ctx) => {
    const admin = requireAdminPermission(ctx, "bulk_orders.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      status: z.enum(["new", "contacted", "quoted", "approved", "converted", "fulfilled", "archived"]).optional(),
      unitPriceKobo: z.coerce.number().int().min(100).max(100000000).optional(),
      discountPercent: z.coerce.number().min(0).max(100).nullable().optional(),
      quotedTotalKobo: z.coerce.number().int().min(0).max(1000000000).nullable().optional(),
      agreedTotalKobo: z.coerce.number().int().min(0).max(1000000000).nullable().optional(),
      quotationSummary: z.string().trim().max(3000).optional(),
      fulfillmentStatus: z.enum(["pending", "processing", "shipped", "delivered", "cancelled"]).optional(),
      trackingNote: z.string().trim().max(1000).optional(),
      contactHistory: z.string().trim().max(4000).optional(),
      adminNotes: z.string().trim().max(3000).optional(),
      convertToPrintedOrder: z.boolean().optional(),
    }).parse(ctx.body || {});
    const nowIso = new Date().toISOString();

    const result = await sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT * FROM public.bulk_orders WHERE id = ${id} FOR UPDATE
      `;
      if (!existing) throw new HttpError(404, "Bulk order not found.");

      const nextStatus = data.status ?? String(existing.status);
      let linkedPrintedOrderId: number | null = existing.linked_printed_order_id
        ? Number(existing.linked_printed_order_id)
        : null;
      let createdPrintedOrder: Record<string, unknown> | null = null;

      if (data.convertToPrintedOrder && linkedPrintedOrderId) {
        throw new HttpError(
          409,
          `Bulk order #${id} has already been converted into linked printed order #${linkedPrintedOrderId}.`,
        );
      }

      if ((data.convertToPrintedOrder || nextStatus === "converted") && !linkedPrintedOrderId) {
        const quantity = Math.max(1, Number(existing.quantity || 1));
        const unitPriceKobo = Number(data.unitPriceKobo ?? existing.unit_price_kobo ?? 500000);
        const agreedTotal =
          data.agreedTotalKobo !== undefined
            ? data.agreedTotalKobo
            : existing.agreed_total_kobo !== null
              ? Number(existing.agreed_total_kobo)
              : null;
        const quotedTotal =
          data.quotedTotalKobo !== undefined
            ? data.quotedTotalKobo
            : existing.quoted_total_kobo !== null
              ? Number(existing.quoted_total_kobo)
              : null;
        const subtotalKobo = Math.max(0, agreedTotal ?? quotedTotal ?? quantity * unitPriceKobo);
        const orderNumber = `BLP-BULK-${id}-${Date.now().toString(36).toUpperCase()}`;

        const [printedOrder] = await tx`
          INSERT INTO public.printed_orders (
            order_number, user_id, bulk_order_id, full_name, email, phone,
            street_address, city, state, country, quantity,
            unit_price_kobo, subtotal_kobo, delivery_fee_kobo, delivery_quote_status,
            final_total_kobo, payment_method, payment_status, payment_reference,
            fulfillment_status, dispatch_exception_note, courier_name, tracking_reference,
            customer_delivery_notes, admin_notes, created_at, updated_at
          ) VALUES (
            ${orderNumber},
            ${existing.user_id ? Number(existing.user_id) : null},
            ${id},
            ${String(existing.contact_name || existing.organization_name || "Bulk Customer")},
            ${String(existing.email || "")},
            ${String(existing.phone || "")},
            ${String(existing.delivery_location || "Bulk delivery location")},
            ${""}, ${""}, ${"Nigeria"},
            ${quantity},
            ${unitPriceKobo},
            ${subtotalKobo},
            ${null},
            'pending_quote',
            ${null},
            'bank_transfer',
            'pending',
            ${null},
            'awaiting_delivery_quotation',
            ${""}, ${""}, ${""},
            ${`Converted from Bulk Order #${id} (${String(existing.organization_name || "")})`},
            ${String(data.adminNotes ?? existing.admin_notes ?? "")},
            ${nowIso},
            ${nowIso}
          )
          RETURNING *
        `;
        createdPrintedOrder = printedOrder;
        linkedPrintedOrderId = Number(printedOrder.id);

        await tx`
          INSERT INTO public.printed_order_items (
            order_id, product_code, product_title, quantity, unit_price_kobo, line_total_kobo, created_at
          ) VALUES (
            ${linkedPrintedOrderId},
            'printed_2027_bulk',
            'The Balanced Life Devotional — 2027 Hardcover (Bulk Order)',
            ${quantity},
            ${unitPriceKobo},
            ${subtotalKobo},
            ${nowIso}
          )
        `;
      }

      const finalStatus = createdPrintedOrder ? "converted" : nextStatus;
      const [updated] = await tx`
        UPDATE public.bulk_orders
        SET status = ${finalStatus},
            unit_price_kobo = COALESCE(${data.unitPriceKobo ?? null}, unit_price_kobo),
            discount_percent = CASE WHEN ${data.discountPercent !== undefined} THEN ${data.discountPercent ?? null} ELSE discount_percent END,
            quoted_total_kobo = CASE WHEN ${data.quotedTotalKobo !== undefined} THEN ${data.quotedTotalKobo ?? null} ELSE quoted_total_kobo END,
            agreed_total_kobo = CASE WHEN ${data.agreedTotalKobo !== undefined} THEN ${data.agreedTotalKobo ?? null} ELSE agreed_total_kobo END,
            quotation_summary = COALESCE(${data.quotationSummary ?? null}, quotation_summary),
            fulfillment_status = COALESCE(${data.fulfillmentStatus ?? null}, fulfillment_status),
            tracking_note = COALESCE(${data.trackingNote ?? null}, tracking_note),
            contact_history = COALESCE(${data.contactHistory ?? null}, contact_history),
            linked_printed_order_id = ${linkedPrintedOrderId},
            admin_notes = COALESCE(${data.adminNotes ?? null}, admin_notes),
            updated_at = ${nowIso}
        WHERE id = ${id}
        RETURNING *
      `;
      return { updated, createdPrintedOrder };
    });

    await logAdminAudit(
      sql,
      admin,
      `Updated bulk order #${id}${result.createdPrintedOrder ? ` and converted to linked printed order #${Number(result.createdPrintedOrder.id)}` : ""}`,
      "bulk_order",
      id,
    );
    const formattedBulk = formatAdminBulkOrder(result.updated);
    return {
      ...formattedBulk,
      bulkOrder: formattedBulk,
      linkedPrintedOrder: result.createdPrintedOrder
        ? formatAdminPrintedOrder(result.createdPrintedOrder)
        : null,
    };
  });

  router.get("/api/v1/admin/inquiries", async (ctx) => {
    requireAdminPermission(ctx, "printed_orders.read");
    const items = await sql`SELECT * FROM public.hardcover_inquiries ORDER BY id DESC LIMIT 200`;
    return { items: items.map(formatAdminInquiry), total: items.length };
  });

  router.patch("/api/v1/admin/inquiries/:id", async (ctx) => {
    const admin = requireAdminPermission(ctx, "printed_orders.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      status: z.enum(["new", "reviewed", "contacted", "fulfilled", "archived"]),
      adminNotes: z.string().trim().max(2000).optional(),
    }).parse(ctx.body);
    const [updated] = await sql`
      UPDATE public.hardcover_inquiries
      SET status = ${data.status},
          admin_notes = COALESCE(${data.adminNotes ?? null}, admin_notes),
          updated_at = ${new Date().toISOString()}
      WHERE id = ${id}
      RETURNING *
    `;
    if (!updated) throw new HttpError(404, "Inquiry not found.");
    await logAdminAudit(sql, admin, `Updated inquiry #${id} (${data.status})`, "inquiry", id);
    return formatAdminInquiry(updated);
  });

  // --- 4. Admin Notification Campaigns & Worker ---
  router.get("/api/v1/admin/notifications/readers", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const search = (ctx.query.get("search") || ctx.query.get("q") || "").trim();
    const segment = (ctx.query.get("segment") || "all").trim() as ReaderAudienceSegment;
    const limit = Number(ctx.query.get("limit")) || 40;
    const items = await searchNotificationReaders(sql, { search, segment, limit });
    return { items };
  });

  router.post("/api/v1/admin/notifications/preview", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const data = z.object({
      targetType: z.enum(["individual", "all", "segment"]),
      targetSegment: z.enum(["free", "pending_payment", "scheduled", "active", "expired", "revoked"]).optional(),
      targetUserId: z.coerce.number().int().positive().optional(),
      category: z.enum(["announcement", "account", "system", "subscription"]).default("announcement"),
      title: z.string().trim().min(2).max(120).default("Preview Notification"),
      body: z.string().trim().min(4).max(600).default("Preview notification content."),
      actionUrl: z.string().trim().max(240).default("/dashboard"),
      scheduledFor: z.string().trim().max(64).nullable().optional(),
    }).parse(ctx.body || {});

    const sanitized = validateAdminNotificationPayload({
      category: data.category,
      title: data.title,
      body: data.body,
      actionUrl: data.actionUrl,
      scheduledFor: data.scheduledFor,
    });
    const audience = await evaluateCampaignRecipients(sql, {
      targetType: data.targetType,
      targetSegment: data.targetSegment,
      targetUserId: data.targetUserId,
      category: sanitized.category,
    });

    return {
      totalMatchedReaders: audience.totalMatchedReaders,
      eligibleCount: audience.eligible.length,
      skippedOptOutCount: audience.skippedOptOutCount,
      subscribedPushReadersCount: audience.subscribedPushReadersCount,
      sampleRecipients: audience.eligible.slice(0, 5).map((r) => ({
        id: r.userId,
        name: r.name,
        accessStatus: r.accessStatus,
      })),
      sanitized,
    };
  });

  router.get("/api/v1/admin/notifications/campaigns", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const page = Math.max(1, Number(ctx.query.get("page")) || 1);
    const limit = Math.min(Math.max(1, Number(ctx.query.get("limit")) || 20), 50);
    const offset = (page - 1) * limit;

    const [[countRow], rows] = await Promise.all([
      sql`SELECT COUNT(*)::int AS total FROM public.admin_notification_campaigns`,
      sql`
        SELECT * FROM public.admin_notification_campaigns
        ORDER BY created_at DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      `,
    ]);
    const total = Number(countRow?.total || 0);
    const items = await Promise.all(rows.map((r) => formatCampaignSummary(sql, r)));
    return {
      items,
      total,
      page,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  });

  router.post("/api/v1/admin/notifications/campaigns", async (ctx) => {
    const data = z.object({
      targetType: z.enum(["individual", "all", "segment"]),
      targetSegment: z.enum(["free", "pending_payment", "scheduled", "active", "expired", "revoked"]).optional(),
      targetUserId: z.coerce.number().int().positive().optional(),
      category: z.enum(["announcement", "account", "system", "subscription"]).default("announcement"),
      title: z.string().trim().min(2).max(120),
      body: z.string().trim().min(4).max(600),
      actionUrl: z.string().trim().max(240).default("/dashboard"),
      scheduledFor: z.string().trim().max(64).nullable().optional(),
      confirmed: z.boolean().optional(),
      idempotencyKey: z.string().trim().min(8).max(120).optional(),
    }).parse(ctx.body);

    const admin =
      data.targetType === "individual"
        ? requireAdminPermission(ctx, "notifications.write")
        : requireAdminPermission(ctx, "notifications.broadcast");

    return await createAndQueueNotificationCampaign(sql, admin, data);
  });

  router.post("/api/v1/admin/notifications/campaigns/:id/cancel", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [existing] = await sql`
      SELECT * FROM public.admin_notification_campaigns WHERE id = ${id} LIMIT 1
    `;
    if (!existing) throw new HttpError(404, "Notification campaign not found.");
    if (!["scheduled", "queued"].includes(String(existing.status))) {
      throw new HttpError(400, "Only scheduled or queued campaigns that have not started can be cancelled.");
    }
    const [campaign] = await sql`
      UPDATE public.admin_notification_campaigns
      SET status = 'cancelled', updated_at = ${nowIso}
      WHERE id = ${id} AND status IN ('scheduled', 'queued')
      RETURNING *
    `;
    await sql`
      UPDATE public.admin_notification_campaign_recipients
      SET status = 'skipped', skip_reason = 'Campaign cancelled by administrator', updated_at = ${nowIso}
      WHERE campaign_id = ${id} AND status = 'pending'
    `;
    await logAdminAudit(
      sql,
      admin,
      `Cancelled notification campaign #${id} ("${String(existing.title)}")`,
      "notifications_campaign",
      id,
    );
    return { campaign: await formatCampaignSummary(sql, campaign) };
  });

  router.post("/api/v1/admin/notifications/run-worker", async (ctx) => {
    requireAdminPermission(ctx, "notifications.write");
    return await runFullNotificationWorkerCycle(sql, ctx.config, { limit: 25 });
  });

  // --- 5. Admin Email Campaigns & Worker ---
  router.post("/api/v1/admin/email/campaigns/preview", async (ctx) => {
    requireAdminPermission(ctx, "notifications.read");
    const data = z.object({
      targetType: z.enum(["individual", "segment", "all"]),
      targetUserId: z.coerce.number().int().positive().optional(),
      audienceChannel: z.enum(["announcements", "community_updates"]).default("announcements"),
    }).parse(ctx.body || {});
    const users = data.targetType === "individual" && data.targetUserId
      ? await sql`SELECT u.id, COALESCE(np.email_announcements_enabled, false) AS ann, COALESCE(np.email_community_updates_enabled, false) AS comm, COALESCE(np.email_suppressed_reason, '') AS supp FROM public.users u LEFT JOIN public.notification_preferences np ON np.user_id = u.id WHERE u.id = ${data.targetUserId} AND u.role = 'reader' AND u.status = 'active'`
      : await sql`SELECT u.id, COALESCE(np.email_announcements_enabled, false) AS ann, COALESCE(np.email_community_updates_enabled, false) AS comm, COALESCE(np.email_suppressed_reason, '') AS supp FROM public.users u LEFT JOIN public.notification_preferences np ON np.user_id = u.id WHERE u.role = 'reader' AND u.status = 'active'`;
    const eligible = users.filter((u) => !u.supp && (data.audienceChannel === "announcements" ? Boolean(u.ann) : Boolean(u.comm)));
    const quota = await getEmailQuotaSnapshot(sql, ctx.config);
    return { eligibleCount: eligible.length, skippedOptOutCount: users.length - eligible.length, quota };
  });

  router.post("/api/v1/admin/email/campaigns", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.broadcast");
    const data = z.object({
      targetType: z.enum(["individual", "segment", "all"]),
      targetSegment: z.string().trim().max(40).optional(),
      targetUserId: z.coerce.number().int().positive().optional(),
      audienceChannel: z.enum(["announcements", "community_updates"]).default("announcements"),
      title: z.string().trim().min(2).max(140),
      body: z.string().trim().min(4).max(4000),
      actionPath: z.string().trim().max(240).default("/dashboard"),
      actionLabel: z.string().trim().min(2).max(60).default("Open Balanced Life App"),
      scheduledFor: z.string().trim().max(64).nullable().optional(),
      idempotencyKey: z.string().trim().min(8).max(120).optional(),
    }).parse(ctx.body);
    const nowIso = new Date().toISOString();
    if (data.scheduledFor && data.scheduledFor <= nowIso) {
      throw new HttpError(400, "Scheduled delivery time must be in the future.");
    }
    const idempotencyKey = data.idempotencyKey || `ec_${admin.id}_${Date.now()}_${newToken(4)}`;
    const users = data.targetType === "individual" && data.targetUserId
      ? await sql`SELECT u.id, u.name, u.email, COALESCE(np.email_announcements_enabled, false) AS ann, COALESCE(np.email_community_updates_enabled, false) AS comm, COALESCE(np.email_suppressed_reason, '') AS supp FROM public.users u LEFT JOIN public.notification_preferences np ON np.user_id = u.id WHERE u.id = ${data.targetUserId} AND u.role = 'reader' AND u.status = 'active'`
      : await sql`SELECT u.id, u.name, u.email, COALESCE(np.email_announcements_enabled, false) AS ann, COALESCE(np.email_community_updates_enabled, false) AS comm, COALESCE(np.email_suppressed_reason, '') AS supp FROM public.users u LEFT JOIN public.notification_preferences np ON np.user_id = u.id WHERE u.role = 'reader' AND u.status = 'active'`;
    const eligible = users.filter((u) => !u.supp && (data.audienceChannel === "announcements" ? Boolean(u.ann) : Boolean(u.comm)));

    const [campaign] = await sql`
      INSERT INTO public.email_campaigns (
        created_by_admin_id, actor_name, actor_email, target_type, target_segment,
        target_user_id, email_type, subject, body_text, action_label, action_url,
        idempotency_key, status, scheduled_for, eligible_count, skipped_opt_out_count,
        confirmed_by_admin, created_at, updated_at
      ) VALUES (
        ${admin.id}, ${admin.name}, ${admin.email}, ${data.targetType}, ${data.targetSegment || ""},
        ${data.targetUserId ?? null}, ${data.audienceChannel === "community_updates" ? "community_update" : "announcement"},
        ${data.title}, ${data.body}, ${data.actionLabel}, ${data.actionPath},
        ${idempotencyKey}, ${data.scheduledFor ? "scheduled" : "queued"}, ${data.scheduledFor || null},
        ${eligible.length}, ${users.length - eligible.length}, true, ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;

    if (!data.scheduledFor) {
      for (const u of eligible) {
        const unsubToken = createUnsubscribeToken(ctx.config, Number(u.id), data.audienceChannel);
        const rendered = renderEmailTemplate("admin_announcement", {
          name: String(u.name || "Reader"),
          subject: data.title,
          body: data.body,
          actionLabel: data.actionLabel,
          actionUrl: `${ctx.config.appOrigin}${data.actionPath.startsWith("/") ? data.actionPath : "/" + data.actionPath}`,
          unsubscribeUrl: `${ctx.config.appOrigin}/unsubscribe?token=${encodeURIComponent(unsubToken)}`,
        });
        await enqueueEmail(sql, {
          userId: Number(u.id),
          campaignId: Number(campaign.id),
          createdByAdminId: admin.id,
          recipientEmail: String(u.email),
          recipientName: String(u.name || ""),
          templateKey: "admin_announcement",
          channelKind:
            data.audienceChannel === "community_updates"
              ? "optional_community"
              : "optional_announcements",
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: `camp_${Number(campaign.id)}_u_${Number(u.id)}`,
        });
      }
    }

    await logAdminAudit(sql, admin, `Created email campaign #${Number(campaign.id)}`, "email_campaign", Number(campaign.id));
    return { campaign };
  });

  router.post("/api/v1/admin/email/campaigns/:id/cancel", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [campaign] = await sql`
      UPDATE public.email_campaigns
      SET status = 'cancelled', updated_at = ${nowIso}
      WHERE id = ${id} AND status IN ('scheduled', 'queued', 'paused')
      RETURNING *
    `;
    if (!campaign) throw new HttpError(404, "Cancellable email campaign not found.");
    await sql`UPDATE public.email_queue SET status = 'cancelled', locked_until = NULL, updated_at = ${nowIso} WHERE campaign_id = ${id} AND status IN ('pending', 'retrying')`;
    await logAdminAudit(sql, admin, `Cancelled email campaign #${id}`, "email_campaign", id);
    return { campaign };
  });

  router.post("/api/v1/admin/email/campaigns/:id/resume", async (ctx) => {
    const admin = requireAdminPermission(ctx, "notifications.write");
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const nowIso = new Date().toISOString();
    const [campaign] = await sql`
      UPDATE public.email_campaigns
      SET status = 'queued', pause_reason = '', updated_at = ${nowIso}
      WHERE id = ${id} AND status = 'paused'
      RETURNING *
    `;
    if (!campaign) throw new HttpError(404, "Paused email campaign not found.");
    await logAdminAudit(sql, admin, `Resumed email campaign #${id}`, "email_campaign", id);
    return { campaign };
  });

  router.post("/api/v1/admin/email/run-worker", async (ctx) => {
    requireAdminPermission(ctx, "notifications.write");
    return await runEmailWorkerBatch(sql, ctx.config, 25);
  });

  router.post("/api/v1/admin/email/neutralize-backlog", async (ctx) => {
    const owner = requireOwner(ctx);
    const data = z
      .object({ cutoffIso: z.string().datetime().optional() })
      .parse(ctx.body || {});
    const summary = await neutralizeHistoricalPendingEmails(sql, data.cutoffIso);
    await logAdminAudit(
      sql,
      owner,
      `Neutralized historical email backlog (${summary.cancelledQueueJobs} queue jobs, ${summary.cancelledCampaigns} campaigns)`,
      "email_queue",
      undefined,
    );
    return summary;
  });

  // --- 6. Staff RBAC Update ---
  router.patch("/api/v1/admin/staff/:id", async (ctx) => {
    const owner = requireOwner(ctx);
    const staffId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z.object({
      name: z.string().trim().min(2).max(100).optional(),
      role: z.enum(ADMIN_ROLES as [string, ...string[]]).optional(),
      status: z.enum(["active", "suspended"]).optional(),
      suspendedReason: z.string().trim().max(500).optional(),
      customPermissions: z.array(z.enum(GRANTABLE_CUSTOM_PERMISSIONS)).optional(),
      resetMfa: z.boolean().optional(),
      unlock: z.boolean().optional(),
      currentPassword: z.string().max(128).optional(),
    }).parse(ctx.body || {});

    await requireRecentPasswordConfirmation(sql, ctx, data.currentPassword);

    if (staffId === owner.id) {
      if (data.status === "suspended") throw new HttpError(400, "You cannot suspend your own owner account.");
      if (data.role && data.role !== "owner") throw new HttpError(400, "You cannot demote your own owner role. Use Ownership Transfer instead.");
    }
    if (data.role === "owner" && staffId !== owner.id) {
      throw new HttpError(400, "Use the Ownership Transfer workflow to transfer Owner privileges.");
    }

    const nowIso = new Date().toISOString();
    const updated = await sql.begin(async (tx) => {
      const [existing] = await tx`SELECT * FROM public.admin_users WHERE id = ${staffId} FOR UPDATE`;
      if (!existing) throw new HttpError(404, "Staff administrator not found.");

      const demotingOrSuspendingOwner =
        String(existing.role) === "owner" &&
        ((data.role !== undefined && data.role !== "owner") || data.status === "suspended");
      if (demotingOrSuspendingOwner) {
        const [ownersCount] = await tx`
          SELECT COUNT(*)::int AS cnt FROM public.admin_users WHERE role = 'owner' AND status = 'active'
        `;
        if (Number(ownersCount?.cnt || 0) <= 1) {
          throw new HttpError(400, "Cannot suspend or demote the last active owner.");
        }
      }

      const [row] = await tx`
        UPDATE public.admin_users
        SET name = COALESCE(${data.name ?? null}, name),
            role = COALESCE(${data.role ?? null}, role),
            status = COALESCE(${data.status ?? null}, status),
            suspended_reason = CASE WHEN ${data.status === "suspended"} THEN COALESCE(${data.suspendedReason ?? ""}, suspended_reason) WHEN ${data.status === "active"} THEN '' ELSE suspended_reason END,
            custom_permissions_json = COALESCE(${data.customPermissions ? JSON.stringify(data.customPermissions) : null}, custom_permissions_json),
            mfa_enabled = CASE WHEN ${Boolean(data.resetMfa)} THEN false ELSE mfa_enabled END,
            mfa_secret_enc = CASE WHEN ${Boolean(data.resetMfa)} THEN NULL ELSE mfa_secret_enc END,
            mfa_pending_secret_enc = CASE WHEN ${Boolean(data.resetMfa)} THEN NULL ELSE mfa_pending_secret_enc END,
            mfa_verified_at = CASE WHEN ${Boolean(data.resetMfa)} THEN NULL ELSE mfa_verified_at END,
            failed_login_attempts = CASE WHEN ${Boolean(data.unlock)} THEN 0 ELSE failed_login_attempts END,
            locked_until = CASE WHEN ${Boolean(data.unlock)} THEN NULL ELSE locked_until END,
            updated_at = ${nowIso}
        WHERE id = ${staffId}
        RETURNING *
      `;
      if (data.resetMfa) {
        await tx`DELETE FROM public.admin_mfa_recovery_codes WHERE admin_id = ${staffId}`;
      }
      const privilegesChanged =
        (data.role !== undefined && data.role !== String(existing.role)) ||
        data.customPermissions !== undefined ||
        data.status === "suspended" ||
        Boolean(data.resetMfa);
      if (privilegesChanged) {
        await tx`DELETE FROM public.admin_sessions WHERE admin_id = ${staffId}`;
      }
      if (data.status === "suspended") {
        await tx`DELETE FROM public.admin_push_subscriptions WHERE admin_id = ${staffId}`;
      }
      return row;
    });

    await logAdminAudit(sql, owner, `Updated staff administrator #${staffId} (${String(updated.email)})`, "admin_user", staffId);
    return { staff: toPublicAdmin(updated, false) };
  });
}

