import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import { getAppSettings } from "../settings.ts";
import { getReaderAccessSummary } from "../access.ts";
import { newToken, tokenHash } from "../crypto.ts";
import {
  enqueueEmail,
  renderEmailTemplate,
  verifyResendWebhookRequest,
  verifyUnsubscribeToken,
} from "../email.ts";
import {
  initializePaystackTransaction,
  settleDigitalPurchaseTransactionally,
  settlePrintedOrderTransactionally,
  verifyPaystackTransaction,
  verifyPaystackWebhookSignature,
} from "../payments.ts";

const inquirySchema = z.object({
  name: z.string().trim().min(2).max(100),
  email: z.email().max(254).transform((v) => v.toLowerCase()),
  phone: z.string().trim().max(40).default(""),
  quantity: z.coerce.number().int().min(1).max(10000).default(1),
  deliveryLocation: z.string().trim().max(200).default(""),
  message: z.string().trim().max(2000).default(""),
  inquiryType: z.enum(["hardcover", "general"]).default("hardcover"),
});

const bulkOrderSchema = z.object({
  contactName: z.string().trim().min(2).max(100),
  organizationName: z.string().trim().min(2).max(160),
  organizationType: z.enum([
    "parent",
    "school",
    "church",
    "youth_organization",
    "other",
  ]),
  email: z.email().max(254).transform((v) => v.toLowerCase()),
  phone: z.string().trim().min(5).max(40),
  quantity: z.coerce.number().int().min(1).max(50000),
  preferredFormat: z.enum(["printed", "digital", "mixed"]).default("printed"),
  deliveryLocation: z.string().trim().min(2).max(240),
  notes: z.string().trim().max(3000).default(""),
});

const printedOrderCreateSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.email().max(254).transform((v) => v.toLowerCase()),
  phone: z.string().trim().min(5).max(40),
  streetAddress: z.string().trim().min(4).max(300),
  city: z.string().trim().min(2).max(100),
  state: z.string().trim().min(2).max(100),
  country: z.string().trim().min(2).max(100).default("Nigeria"),
  deliveryLandmark: z.string().trim().max(240).default(""),
  quantity: z.coerce.number().int().min(1).max(10000),
  customerDeliveryNotes: z.string().trim().max(2000).default(""),
});

export function registerPublicRoutes(router: EdgeRouter, sql: SqlClient) {
  // Basic liveness probe — no database query, zero sensitive infrastructure details.
  const livenessHandler = () => ({
    status: "ok",
    service: "balanced-life-api",
    timestamp: new Date().toISOString(),
  });

  // Readiness probe — verifies database connectivity without exposing host/schema/error details.
  const readinessHandler = async () => {
    try {
      await sql`SELECT 1`;
      return {
        status: "ready",
        database: "ok",
        timestamp: new Date().toISOString(),
      };
    } catch {
      throw new HttpError(503, "Service temporarily unavailable.");
    }
  };

  router.get("/health", livenessHandler);
  router.get("/api/v1/health", livenessHandler);
  router.get("/ready", readinessHandler);
  router.get("/api/v1/ready", readinessHandler);

  router.get("/api/v1/config", async (ctx) => {
    const [settings, themes, counts] = await Promise.all([
      getAppSettings(sql),
      sql`SELECT month, title, description FROM public.monthly_themes ORDER BY month ASC`,
      sql`
        SELECT
          COUNT(*)::int AS total_entries,
          COUNT(*) FILTER (WHERE published = true)::int AS published_count
        FROM public.devotionals
      `,
    ]);
    const currentDate = new Date().toISOString().slice(0, 10);
    return {
      currentDate,
      isUpcomingYear: currentDate < "2027-01-01",
      cover: "/brand/book-cover.png",
      authorPortrait: "/brand/author-profile.png",
      publishedCount: Number(counts[0]?.published_count || 0),
      totalEntriesCount: Number(counts[0]?.total_entries || 0),
      themes,
      settings,
      payments: {
        configured: ctx.config.paystack.configured,
        mode: ctx.config.paystack.mode,
        provider: "paystack",
        publicKey: ctx.config.paystack.publicKey,
      },
      email: {
        configured: ctx.config.email.configured,
        provider: ctx.config.email.provider,
      },
      webPush: {
        configured: ctx.config.webPush.configured,
        publicKey: ctx.config.webPush.publicKey,
      },
    };
  });

  router.get("/api/v1/plans", () => []);

  router.get("/api/v1/themes", async () => {
    const [themes, rows] = await Promise.all([
      sql`SELECT month, title, description FROM public.monthly_themes ORDER BY month ASC`,
      sql`SELECT date FROM public.devotionals WHERE published = true`,
    ]);
    return themes.map((t: Record<string, unknown>) => ({
      month: Number(t.month),
      title: String(t.title),
      description: String(t.description),
      publishedReadings: rows.filter(
        (r: Record<string, unknown>) => Number(String(r.date).slice(5, 7)) === Number(t.month),
      ).length,
    }));
  });

  router.get("/api/v1/devotionals", async (ctx) => {
    const month = ctx.query.get("month");
    const theme = ctx.query.get("theme");
    const search = ctx.query.get("search")?.trim().toLowerCase() || "";
    const sortDesc = ctx.query.get("sort") === "desc";

    const rows = sortDesc
      ? await sql`
          SELECT id, date, title, theme, sample, published
          FROM public.devotionals
          WHERE published = true
          ORDER BY date DESC
        `
      : await sql`
          SELECT id, date, title, theme, sample, published
          FROM public.devotionals
          WHERE published = true
          ORDER BY date ASC
        `;

    let completedIds = new Set<number>();
    let savedIds = new Set<number>();
    if (ctx.user) {
      const [prog, bm] = await Promise.all([
        sql`SELECT devotional_id FROM public.reading_progress WHERE user_id = ${ctx.user.id}`,
        sql`SELECT devotional_id FROM public.bookmarks WHERE user_id = ${ctx.user.id}`,
      ]);
      completedIds = new Set(prog.map((r: Record<string, unknown>) => Number(r.devotional_id)));
      savedIds = new Set(bm.map((r: Record<string, unknown>) => Number(r.devotional_id)));
    }

    return rows
      .filter((e: Record<string, unknown>) => {
        const mNum = Number(String(e.date).slice(5, 7));
        if (month && month !== "all" && !Number.isNaN(Number(month)) && mNum !== Number(month)) {
          return false;
        }
        if (theme && theme !== "all" && String(e.theme) !== theme) return false;
        if (search) {
          const hay = `${e.date} ${e.title} ${e.theme}`.toLowerCase();
          if (!hay.includes(search)) return false;
        }
        return true;
      })
      .map((e: Record<string, unknown>) => ({
        id: Number(e.id),
        date: String(e.date),
        title: String(e.title),
        theme: String(e.theme),
        sample: Boolean(e.sample),
        published: Boolean(e.published),
        completed: completedIds.has(Number(e.id)),
        saved: savedIds.has(Number(e.id)),
      }));
  });

  router.get("/api/v1/devotionals/:id", async (ctx) => {
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const rows = await sql`
      SELECT * FROM public.devotionals
      WHERE id = ${id} AND published = true
      LIMIT 1
    `;
    const entry = rows[0];
    if (!entry) throw new HttpError(404, "Devotional entry not found.");

    const isSample = Boolean(entry.sample);
    let premiumAllowed = false;
    if (ctx.user) {
      const access = await getReaderAccessSummary(sql, ctx.user.id);
      premiumAllowed = access.hasAccess;
    }
    const hasFullAccess = isSample || premiumAllowed;

    if (!hasFullAccess) {
      return {
        id: Number(entry.id),
        date: String(entry.date),
        title: String(entry.title),
        theme: String(entry.theme),
        sample: false,
        published: true,
        locked: true,
        completed: false,
        saved: false,
        accountabilityEntry: null,
        previousId: null,
        nextId: null,
        bibleText: "",
        memoryVerse: "",
        reflection: "",
        thinkAbout: "",
        prayer: "",
        challenge: "",
      };
    }

    const [publishedList, progressRows, bookmarkRows, journalRows] = await Promise.all([
      sql`SELECT id, sample FROM public.devotionals WHERE published = true ORDER BY date ASC`,
      ctx.user
        ? sql`SELECT 1 FROM public.reading_progress WHERE user_id = ${ctx.user.id} AND devotional_id = ${id} LIMIT 1`
        : Promise.resolve([]),
      ctx.user
        ? sql`SELECT 1 FROM public.bookmarks WHERE user_id = ${ctx.user.id} AND devotional_id = ${id} LIMIT 1`
        : Promise.resolve([]),
      ctx.user
        ? sql`
            SELECT id, user_id AS "userId", devotional_id AS "devotionalId",
                   title, lesson_learned AS "lessonLearned", body,
                   action_step AS "actionStep", prayer_focus AS "prayerFocus",
                   created_at AS "createdAt", updated_at AS "updatedAt"
            FROM public.journal_entries
            WHERE user_id = ${ctx.user.id} AND devotional_id = ${id}
            ORDER BY updated_at DESC, id DESC
            LIMIT 1
          `
        : Promise.resolve([]),
    ]);

    const accessibleIds = publishedList
      .filter((item: Record<string, unknown>) => Boolean(item.sample) || premiumAllowed)
      .map((item: Record<string, unknown>) => Number(item.id));
    const idx = accessibleIds.indexOf(id);

    return {
      id: Number(entry.id),
      date: String(entry.date),
      title: String(entry.title),
      theme: String(entry.theme),
      bibleText: String(entry.bible_text),
      memoryVerse: String(entry.memory_verse),
      reflection: String(entry.reflection),
      thinkAbout: String(entry.think_about),
      prayer: String(entry.prayer),
      challenge: String(entry.challenge),
      sample: isSample,
      published: true,
      locked: false,
      completed: progressRows.length > 0,
      saved: bookmarkRows.length > 0,
      accountabilityEntry: journalRows[0] || null,
      previousId: idx > 0 ? accessibleIds[idx - 1] : null,
      nextId: idx >= 0 && idx < accessibleIds.length - 1 ? accessibleIds[idx + 1] : null,
    };
  });

  router.post("/api/v1/inquiries", async (ctx) => {
    const data = inquirySchema.parse(ctx.body);
    const nowIso = new Date().toISOString();
    const [row] = await sql`
      INSERT INTO public.hardcover_inquiries (
        name, email, phone, quantity, delivery_location, message, inquiry_type,
        status, admin_notes, created_at, updated_at
      ) VALUES (
        ${data.name}, ${data.email}, ${data.phone}, ${data.quantity},
        ${data.deliveryLocation}, ${data.message}, ${data.inquiryType},
        'new', '', ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    return { id: Number(row.id), status: String(row.status), createdAt: String(row.created_at) };
  });

  router.post("/api/v1/bulk-orders", async (ctx) => {
    const data = bulkOrderSchema.parse(ctx.body);
    const settings = await getAppSettings(sql);
    const nowIso = new Date().toISOString();
    const [row] = await sql`
      INSERT INTO public.bulk_orders (
        user_id, contact_name, organization_name, organization_type,
        email, phone, quantity, preferred_format, delivery_location, notes,
        status, unit_price_kobo, discount_percent, quoted_total_kobo, agreed_total_kobo,
        quotation_summary, fulfillment_status, tracking_note, contact_history,
        admin_notes, created_at, updated_at
      ) VALUES (
        ${ctx.user?.id ?? null}, ${data.contactName}, ${data.organizationName}, ${data.organizationType},
        ${data.email}, ${data.phone}, ${data.quantity}, ${data.preferredFormat}, ${data.deliveryLocation}, ${data.notes},
        'new', ${settings.hardcoverPriceKobo}, NULL, NULL, NULL,
        '', 'pending', '', '', '', ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;
    return {
      id: Number(row.id),
      status: String(row.status),
      discountPercent: null,
      quotedTotalKobo: null,
      createdAt: String(row.created_at),
    };
  });

  router.post("/api/v1/printed-orders", async (ctx) => {
    const data = printedOrderCreateSchema.parse(ctx.body);
    const settings = await getAppSettings(sql);
    const nowIso = new Date().toISOString();
    const unitPriceKobo = settings.hardcoverPriceKobo || 500000;
    const subtotalKobo = unitPriceKobo * data.quantity;
    const orderNumber = `BLP-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${newToken(3).toUpperCase()}`;
    const accessToken = newToken(24);
    const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();

    const created = await sql.begin(async (tx) => {
      const [order] = await tx`
        INSERT INTO public.printed_orders (
          order_number, user_id, full_name, email, phone,
          street_address, city, state, country, delivery_landmark,
          quantity, unit_price_kobo, subtotal_kobo, delivery_fee_kobo,
          delivery_quote_status, delivery_quote_note, final_total_kobo,
          currency, payment_method, payment_status, fulfillment_status,
          customer_delivery_notes, created_at, updated_at
        ) VALUES (
          ${orderNumber}, ${ctx.user?.id ?? null}, ${data.fullName}, ${data.email}, ${data.phone},
          ${data.streetAddress}, ${data.city}, ${data.state}, ${data.country}, ${data.deliveryLandmark},
          ${data.quantity}, ${unitPriceKobo}, ${subtotalKobo}, NULL,
          'pending_quote', '', NULL,
          'NGN', 'unselected', 'pending', 'awaiting_delivery_quotation',
          ${data.customerDeliveryNotes}, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
      await tx`
        INSERT INTO public.printed_order_items (
          order_id, product_code, product_title, quantity, unit_price_kobo, line_total_kobo, created_at
        ) VALUES (
          ${Number(order.id)}, 'printed_2027', 'The Balanced Life Devotional — 2027 Printed Book',
          ${data.quantity}, ${unitPriceKobo}, ${subtotalKobo}, ${nowIso}
        )
      `;
      await tx`
        INSERT INTO public.printed_order_access_tokens (token_hash, order_id, expires_at, created_at)
        VALUES (${tokenHash(accessToken)}, ${Number(order.id)}, ${expiresAt}, ${nowIso})
      `;
      return order;
    });

    const formattedSubtotal = `₦${Math.round(subtotalKobo / 100).toLocaleString("en-NG")}`;
    const orderTrackingUrl = `${ctx.config.appOrigin}/order-printed?order=${encodeURIComponent(orderNumber)}&token=${encodeURIComponent(accessToken)}`;
    const rendered = renderEmailTemplate(
      "printed_order_received",
      {
        name: data.fullName,
        orderNumber,
        quantity: String(data.quantity),
        subtotal: formattedSubtotal,
        address: `${data.streetAddress}, ${data.city}, ${data.state}, ${data.country}`,
        actionUrl: orderTrackingUrl,
      },
      ctx.config.appOrigin,
    );
    await enqueueEmail(sql, {
      userId: ctx.user?.id ?? null,
      recipientEmail: data.email,
      recipientName: data.fullName,
      templateKey: "printed_order_received",
      channelKind: "transactional",
      subject: rendered.subject,
      htmlBody: rendered.html,
      textBody: rendered.text,
      idempotencyKey: `printed-order-received:${Number(created.id)}`,
    });

    return {
      order: created,
      orderAccessToken: accessToken,
    };
  });

  router.get("/api/v1/printed-orders/lookup", async (ctx) => {
    const orderNumber = (ctx.query.get("orderNumber") || "").trim();
    const token = (ctx.query.get("token") || "").trim();
    if (!orderNumber) throw new HttpError(400, "Order number is required.");
    const [order] = await sql`SELECT * FROM public.printed_orders WHERE order_number = ${orderNumber} LIMIT 1`;
    if (!order) throw new HttpError(404, "Printed order not found.");
    const isOwner = ctx.user && Number(order.user_id) === ctx.user.id;
    let validToken = false;
    if (token) {
      validToken = (await sql`
        SELECT 1 FROM public.printed_order_access_tokens
        WHERE token_hash = ${tokenHash(token)} AND order_id = ${Number(order.id)}
          AND expires_at > ${new Date().toISOString()} LIMIT 1
      `).length > 0;
    }
    if (!isOwner && !validToken) {
      throw new HttpError(403, "Valid order access link or account sign-in is required.");
    }
    const items = await sql`SELECT * FROM public.printed_order_items WHERE order_id = ${Number(order.id)} ORDER BY id ASC`;
    return { order, items };
  });

  router.post("/api/v1/printed-orders/request-access", async (ctx) => {
    const data = z.object({
      orderNumber: z.string().trim().min(4).max(60),
      email: z.email().max(254).transform((v) => v.toLowerCase()),
    }).parse(ctx.body);
    const [order] = await sql`
      SELECT id, email FROM public.printed_orders
      WHERE order_number = ${data.orderNumber} AND lower(email) = ${data.email} LIMIT 1
    `;
    if (order) {
      const accessToken = newToken(24);
      const nowIso = new Date().toISOString();
      await sql`
        INSERT INTO public.printed_order_access_tokens (token_hash, order_id, expires_at, created_at)
        VALUES (${tokenHash(accessToken)}, ${Number(order.id)}, ${new Date(Date.now() + 7 * 86400000).toISOString()}, ${nowIso})
      `;
    }
    return {
      ok: true,
      message: "If the order number and email match, an access link has been issued.",
    };
  });

  router.post("/api/v1/printed-orders/:id/approve-quote", async (ctx) => {
    const orderId = z.coerce.number().int().positive().parse(ctx.params.id);
    const body = (ctx.body || {}) as { token?: string; orderAccessToken?: string };
    const token = String(body.token || body.orderAccessToken || "").trim();
    const [order] = await sql`SELECT * FROM public.printed_orders WHERE id = ${orderId} LIMIT 1`;
    if (!order) throw new HttpError(404, "Printed order not found.");
    const isOwner = ctx.user && Number(order.user_id) === ctx.user.id;
    const validToken = token
      ? (await sql`SELECT 1 FROM public.printed_order_access_tokens WHERE token_hash = ${tokenHash(token)} AND order_id = ${orderId} AND expires_at > ${new Date().toISOString()} LIMIT 1`).length > 0
      : false;
    if (!isOwner && !validToken) throw new HttpError(403, "Order access verification is required.");
    if (order.delivery_fee_kobo === null || order.final_total_kobo === null) {
      throw new HttpError(400, "Delivery quotation has not been set yet.");
    }
    const nowIso = new Date().toISOString();
    const [updated] = await sql`
      UPDATE public.printed_orders
      SET delivery_quote_status = 'customer_approved',
          customer_approved_quote_at = ${nowIso},
          fulfillment_status = CASE WHEN fulfillment_status = 'awaiting_delivery_quotation' THEN 'awaiting_payment' ELSE fulfillment_status END,
          updated_at = ${nowIso}
      WHERE id = ${orderId}
      RETURNING *
    `;
    return { order: updated };
  });

  router.post("/api/v1/printed-orders/:id/pay", async (ctx) => {
    const orderId = z.coerce.number().int().positive().parse(ctx.params.id);
    const body = z.object({
      paymentMethod: z.enum(["paystack", "bank_transfer"]).default("paystack"),
      transferReference: z.string().trim().max(120).optional(),
      payerNote: z.string().trim().max(1000).optional(),
      token: z.string().trim().max(200).optional(),
      orderAccessToken: z.string().trim().max(200).optional(),
    }).parse(ctx.body || {});
    const token = String(body.token || body.orderAccessToken || "").trim();
    const [order] = await sql`SELECT * FROM public.printed_orders WHERE id = ${orderId} LIMIT 1`;
    if (!order) throw new HttpError(404, "Printed order not found.");
    const isOwner = ctx.user && Number(order.user_id) === ctx.user.id;
    const validToken = token
      ? (await sql`SELECT 1 FROM public.printed_order_access_tokens WHERE token_hash = ${tokenHash(token)} AND order_id = ${orderId} AND expires_at > ${new Date().toISOString()} LIMIT 1`).length > 0
      : false;
    if (!isOwner && !validToken) throw new HttpError(403, "Order access verification is required.");
    if (order.final_total_kobo === null || !["customer_approved", "not_required"].includes(String(order.delivery_quote_status))) {
      throw new HttpError(400, "Delivery quotation must be approved before payment.");
    }
    const nowIso = new Date().toISOString();
    if (body.paymentMethod === "bank_transfer") {
      const settings = await getAppSettings(sql);
      if (!settings.bankTransferEnabled) throw new HttpError(400, "Bank transfer is currently disabled.");
      const [updated] = await sql`
        UPDATE public.printed_orders
        SET payment_method = 'bank_transfer',
            transfer_reference = ${body.transferReference || ""},
            payer_note = ${body.payerNote || ""},
            payment_status = ${body.transferReference ? "awaiting_verification" : "pending"},
            updated_at = ${nowIso}
        WHERE id = ${orderId}
        RETURNING *
      `;
      return { order: updated };
    }
    const reference = `BLP_${orderId}_${newToken(6)}`;
    const init = await initializePaystackTransaction(ctx.config, {
      email: String(order.email),
      amountKobo: Number(order.final_total_kobo),
      reference,
      callbackUrl: `${ctx.config.appOrigin}/order-printed?order=${encodeURIComponent(String(order.order_number))}&reference=${encodeURIComponent(reference)}`,
      metadata: { kind: "printed_order", orderId, orderNumber: String(order.order_number) },
    });
    await sql`
      UPDATE public.printed_orders
      SET payment_method = 'paystack', payment_reference = ${init.reference}, authorization_url = ${init.authorizationUrl}, updated_at = ${nowIso}
      WHERE id = ${orderId}
    `;
    return init;
  });

  router.post("/api/v1/printed-orders/verify", async (ctx) => {
    const { reference } = z.object({ reference: z.string().trim().min(6).max(120) }).parse(ctx.body);
    return await settlePrintedOrderTransactionally(sql, reference, await verifyPaystackTransaction(ctx.config, reference));
  });

  router.get("/api/v1/email/unsubscribe", async (ctx) => {
    const token = (ctx.query.get("token") || "").trim();
    const verified = verifyUnsubscribeToken(ctx.config, token);
    if (!verified) return { valid: false };
    const [u] = await sql`SELECT id, email FROM public.users WHERE id = ${verified.userId} LIMIT 1`;
    if (!u) return { valid: false };
    const [prefs] = await sql`SELECT * FROM public.notification_preferences WHERE user_id = ${verified.userId} LIMIT 1`;
    return { valid: true, email: String(u.email), scope: verified.scope, preferences: prefs || null };
  });

  router.post("/api/v1/email/unsubscribe", async (ctx) => {
    const data = z.object({
      token: z.string().trim().min(10).max(512),
      scope: z.enum(["daily_reminder", "announcements", "community_updates", "expiry_reminder", "all_optional"]).optional(),
    }).parse(ctx.body);
    const verified = verifyUnsubscribeToken(ctx.config, data.token);
    if (!verified) throw new HttpError(400, "Invalid or expired unsubscribe link.");
    const scope = data.scope || verified.scope;
    const nowIso = new Date().toISOString();
    await sql`INSERT INTO public.notification_preferences (user_id, updated_at) VALUES (${verified.userId}, ${nowIso}) ON CONFLICT (user_id) DO NOTHING`;
    const [updated] = await sql`
      UPDATE public.notification_preferences
      SET email_daily_reminder_enabled = CASE WHEN ${scope} IN ('daily_reminder', 'all_optional') THEN false ELSE email_daily_reminder_enabled END,
          email_announcements_enabled = CASE WHEN ${scope} IN ('announcements', 'all_optional') THEN false ELSE email_announcements_enabled END,
          email_community_updates_enabled = CASE WHEN ${scope} IN ('community_updates', 'all_optional') THEN false ELSE email_community_updates_enabled END,
          updated_at = ${nowIso}
      WHERE user_id = ${verified.userId}
      RETURNING *
    `;
    return { ok: true, scope, preferences: updated };
  });

  router.get("/api/v1/printed-orders/:orderNumber", async (ctx) => {
    const orderNumber = ctx.params.orderNumber.trim();
    const token = ctx.query.get("token")?.trim() || "";
    const rows = await sql`
      SELECT * FROM public.printed_orders WHERE order_number = ${orderNumber} LIMIT 1
    `;
    const order = rows[0];
    if (!order) throw new HttpError(404, "Printed order not found.");

    const isOwner = ctx.user && Number(order.user_id) === ctx.user.id;
    let validToken = false;
    if (token) {
      const nowIso = new Date().toISOString();
      const tRows = await sql`
        SELECT 1 FROM public.printed_order_access_tokens
        WHERE token_hash = ${tokenHash(token)}
          AND order_id = ${Number(order.id)}
          AND expires_at > ${nowIso}
        LIMIT 1
      `;
      validToken = tRows.length > 0;
    }
    if (!isOwner && !validToken) {
      throw new HttpError(403, "Valid order access link or account sign-in is required.");
    }
    return { order };
  });

  router.post("/api/v1/printed-orders/:orderNumber/pay", async (ctx) => {
    const orderNumber = ctx.params.orderNumber.trim();
    const body = (ctx.body || {}) as Record<string, unknown>;
    const token = String(body.token || body.orderAccessToken || "").trim();
    const rows = await sql`
      SELECT * FROM public.printed_orders WHERE order_number = ${orderNumber} LIMIT 1
    `;
    const order = rows[0];
    if (!order) throw new HttpError(404, "Printed order not found.");

    const isOwner = ctx.user && Number(order.user_id) === ctx.user.id;
    if (!isOwner && token) {
      const tRows = await sql`
        SELECT 1 FROM public.printed_order_access_tokens
        WHERE token_hash = ${tokenHash(token)} AND order_id = ${Number(order.id)}
          AND expires_at > ${new Date().toISOString()}
        LIMIT 1
      `;
      if (tRows.length === 0) throw new HttpError(403, "Order access token is invalid or expired.");
    } else if (!isOwner) {
      throw new HttpError(403, "Order access verification is required.");
    }

    if (order.final_total_kobo === null || order.delivery_quote_status !== "customer_approved") {
      throw new HttpError(400, "Delivery quotation must be approved before payment.");
    }

    const reference = `BLP_${Number(order.id)}_${newToken(6)}`;
    const init = await initializePaystackTransaction(ctx.config, {
      email: String(order.email),
      amountKobo: Number(order.final_total_kobo),
      reference,
      callbackUrl: `${ctx.config.appOrigin}/order-printed?order=${encodeURIComponent(orderNumber)}&reference=${encodeURIComponent(reference)}`,
      metadata: { kind: "printed_order", orderId: Number(order.id), orderNumber },
    });

    await sql`
      UPDATE public.printed_orders
      SET payment_method = 'paystack',
          payment_reference = ${init.reference},
          authorization_url = ${init.authorizationUrl},
          updated_at = ${new Date().toISOString()}
      WHERE id = ${Number(order.id)}
    `;
    return init;
  });

  router.post("/api/v1/printed-orders/:orderNumber/verify", async (ctx) => {
    const body = z
      .object({ reference: z.string().trim().min(6).max(120) })
      .parse(ctx.body);
    const verification = await verifyPaystackTransaction(ctx.config, body.reference);
    return await settlePrintedOrderTransactionally(sql, body.reference, verification);
  });

  router.post("/api/v1/webhooks/paystack", async (ctx) => {
    const signature = ctx.req.headers.get("x-paystack-signature");
    if (!verifyPaystackWebhookSignature(ctx.config, ctx.rawBody, signature)) {
      throw new HttpError(401, "Invalid Paystack webhook signature.");
    }
    const event = (ctx.body || {}) as {
      event?: string;
      data?: { reference?: string; amount?: number; currency?: string; id?: string | number; paid_at?: string; status?: string };
    };
    const reference = String(event.data?.reference || "").trim();
    if (!reference || event.event !== "charge.success") {
      return { processed: true, ignored: true };
    }

    const verification = {
      reference,
      status: "succeeded" as const,
      amountKobo: Number(event.data?.amount) || 0,
      currency: String(event.data?.currency || "NGN").toUpperCase(),
      providerTransactionId: String(event.data?.id || ""),
      paidAt: event.data?.paid_at || new Date().toISOString(),
    };

    const dig = await sql`SELECT id FROM public.digital_purchases WHERE reference = ${reference} LIMIT 1`;
    if (dig.length > 0) {
      const res = await settleDigitalPurchaseTransactionally(sql, reference, verification);
      return { processed: true, kind: "digital", replayed: res.replayed };
    }
    const pr = await sql`SELECT id FROM public.printed_orders WHERE payment_reference = ${reference} LIMIT 1`;
    if (pr.length > 0) {
      const res = await settlePrintedOrderTransactionally(sql, reference, verification);
      return { processed: true, kind: "printed", replayed: res.replayed };
    }
    return { processed: true, matched: false };
  });

  router.post("/api/v1/webhooks/email", async (ctx) => {
    if (ctx.config.email.webhookSecret || ctx.config.isProduction) {
      const valid = verifyResendWebhookRequest({
        secret: ctx.config.email.webhookSecret,
        rawBody: ctx.rawBody,
        svixId: ctx.req.headers.get("svix-id") || "",
        svixTimestamp: ctx.req.headers.get("svix-timestamp") || "",
        svixSignature: ctx.req.headers.get("svix-signature") || "",
        sharedSecretHeader: ctx.req.headers.get("x-email-webhook-secret") || "",
      });
      if (!valid) {
        throw new HttpError(401, "Invalid email webhook signature.");
      }
    }

    const raw = (ctx.body || {}) as Record<string, unknown>;
    const resendType = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
    const resendData = (raw.data && typeof raw.data === "object" ? raw.data : {}) as Record<string, unknown>;

    type NormalizedEmailEvent = {
      eventType: "sent" | "delivered" | "delivery_delayed" | "bounced" | "complained" | "failed";
      suppress: boolean;
      email: string;
      providerMessageId: string;
      providerEventId: string;
      providerName: string;
      detail: string;
    };

    let normalized: NormalizedEmailEvent;

    if (resendType.startsWith("email.")) {
      const toField = resendData.to;
      const firstTo = Array.isArray(toField)
        ? String(toField[0] || "")
        : typeof toField === "string"
        ? toField
        : "";
      const email = firstTo.trim().toLowerCase();
      const providerMessageId = String(resendData.email_id || resendData.id || "").trim();
      const providerEventId = (
        ctx.req.headers.get("svix-id") ||
        String(raw.id || `${resendType}:${providerMessageId}:${String(raw.created_at || "")}`)
      ).trim();

      let eventType: NormalizedEmailEvent["eventType"] = "sent";
      let suppress = false;
      if (resendType === "email.delivered") eventType = "delivered";
      else if (resendType === "email.delivery_delayed") eventType = "delivery_delayed";
      else if (resendType === "email.bounced") {
        eventType = "bounced";
        suppress = true;
      } else if (resendType === "email.complained") {
        eventType = "complained";
        suppress = true;
      } else if (resendType === "email.failed") {
        eventType = "failed";
      }

      const bounceObj = (resendData.bounce && typeof resendData.bounce === "object"
        ? resendData.bounce
        : {}) as Record<string, unknown>;
      const detail = String(
        bounceObj.message ||
          resendData.reason ||
          resendData.error ||
          resendType,
      ).slice(0, 400);

      normalized = {
        eventType,
        suppress,
        email,
        providerMessageId,
        providerEventId,
        providerName: "resend",
        detail,
      };
    } else {
      const parsed = z
        .object({
          eventType: z.enum([
            "sent",
            "delivered",
            "delivery_delayed",
            "bounce",
            "bounced",
            "hard_bounce",
            "soft_bounce",
            "complaint",
            "complained",
            "failed",
          ]),
          email: z.email().max(254).transform((v) => v.toLowerCase()),
          providerMessageId: z.string().max(200).optional(),
          providerEventId: z.string().max(200).optional(),
          detail: z.string().max(400).optional(),
        })
        .parse(ctx.body);

      const isBounce =
        parsed.eventType === "bounce" ||
        parsed.eventType === "bounced" ||
        parsed.eventType === "hard_bounce" ||
        parsed.eventType === "soft_bounce";
      const isComplaint =
        parsed.eventType === "complaint" || parsed.eventType === "complained";

      const mappedType: NormalizedEmailEvent["eventType"] = isBounce
        ? "bounced"
        : isComplaint
        ? "complained"
        : parsed.eventType === "delivered"
        ? "delivered"
        : parsed.eventType === "delivery_delayed"
        ? "delivery_delayed"
        : parsed.eventType === "failed"
        ? "failed"
        : "sent";

      normalized = {
        eventType: mappedType,
        suppress:
          parsed.eventType === "bounce" ||
          parsed.eventType === "bounced" ||
          parsed.eventType === "hard_bounce" ||
          isComplaint,
        email: parsed.email,
        providerMessageId: (parsed.providerMessageId || "").trim(),
        providerEventId: (parsed.providerEventId || "").trim(),
        providerName: ctx.config.email.provider || "resend",
        detail: (parsed.detail || parsed.eventType).slice(0, 400),
      };
    }

    const nowIso = new Date().toISOString();

    const STATUS_RANK: Record<string, number> = {
      pending: 0,
      processing: 0,
      retrying: 0,
      delivery_delayed: 5,
      sent: 10,
      failed: 20,
      delivered: 30,
      bounced: 40,
      complained: 50,
    };

    const result = await sql.begin(async (tx) => {
      // Strictly match by provider_message_id ONLY — never fall back to recipient_email,
      // which could corrupt an unrelated email record.
      let queueRow: Record<string, unknown> | undefined;
      if (normalized.providerMessageId) {
        const rows = await tx`
          SELECT id, status, recipient_email
          FROM public.email_queue
          WHERE provider_message_id = ${normalized.providerMessageId}
          ORDER BY id DESC
          LIMIT 1
          FOR UPDATE
        `;
        queueRow = rows[0];
      }

      let updatedQueueId: number | null = null;
      let duplicate = false;
      const matched = Boolean(queueRow);

      if (queueRow) {
        const queueId = Number(queueRow.id);
        if (normalized.providerEventId) {
          const inserted = await tx`
            INSERT INTO public.email_delivery_events (
              email_queue_id, event_type, provider_name, provider_event_id, detail, created_at
            ) VALUES (
              ${queueId}, ${normalized.eventType}, ${normalized.providerName},
              ${normalized.providerEventId}, ${normalized.detail}, ${nowIso}
            )
            ON CONFLICT (provider_name, provider_event_id) WHERE provider_event_id <> '' DO NOTHING
            RETURNING id
          `;
          if (inserted.length === 0) {
            duplicate = true;
            return { matched: true, duplicate: true, updatedQueueId: null, suppressedUserId: null };
          }
        } else {
          await tx`
            INSERT INTO public.email_delivery_events (
              email_queue_id, event_type, provider_name, provider_event_id, detail, created_at
            ) VALUES (
              ${queueId}, ${normalized.eventType}, ${normalized.providerName},
              '', ${normalized.detail}, ${nowIso}
            )
          `;
        }

        const currentStatus = String(queueRow.status || "pending");
        const currentRank = STATUS_RANK[currentStatus] ?? 0;
        const incomingRank = STATUS_RANK[normalized.eventType] ?? 0;

        // Monotonic state progression: out-of-order events (e.g. 'sent' or 'delivery_delayed'
        // arriving after 'delivered'/'bounced'/'complained') never downgrade the email state.
        if (normalized.eventType !== "delivery_delayed" && incomingRank > currentRank) {
          updatedQueueId = queueId;
          if (normalized.eventType === "delivered") {
            await tx`
              UPDATE public.email_queue
              SET status = 'delivered',
                  delivered_at = COALESCE(delivered_at, ${nowIso}),
                  updated_at = ${nowIso}
              WHERE id = ${queueId}
            `;
          } else if (normalized.eventType === "bounced") {
            await tx`
              UPDATE public.email_queue
              SET status = 'bounced',
                  bounced_at = COALESCE(bounced_at, ${nowIso}),
                  last_error = ${normalized.detail},
                  updated_at = ${nowIso}
              WHERE id = ${queueId}
            `;
          } else if (normalized.eventType === "complained") {
            await tx`
              UPDATE public.email_queue
              SET status = 'complained',
                  complained_at = COALESCE(complained_at, ${nowIso}),
                  last_error = ${normalized.detail},
                  updated_at = ${nowIso}
              WHERE id = ${queueId}
            `;
          } else if (normalized.eventType === "failed") {
            await tx`
              UPDATE public.email_queue
              SET status = 'failed',
                  last_error = ${normalized.detail},
                  updated_at = ${nowIso}
              WHERE id = ${queueId}
            `;
          } else if (normalized.eventType === "sent") {
            await tx`
              UPDATE public.email_queue
              SET status = 'sent',
                  sent_at = COALESCE(sent_at, ${nowIso}),
                  updated_at = ${nowIso}
              WHERE id = ${queueId}
            `;
          }
        }
      }

      // Safely reconcile bounce/complaint suppression even if provider_message_id was unmatched,
      // without touching any unrelated email_queue rows.
      const suppressionEmail = normalized.email || String(queueRow?.recipient_email || "").trim().toLowerCase();
      let suppressedUserId: number | null = null;
      if (normalized.suppress && suppressionEmail) {
        const users = await tx`SELECT id FROM public.users WHERE lower(email) = ${suppressionEmail} LIMIT 1`;
        if (users[0]) {
          suppressedUserId = Number(users[0].id);
          await tx`
            INSERT INTO public.notification_preferences (
              user_id, email_suppressed_reason, email_suppressed_at,
              email_daily_reminder_enabled, email_announcements_enabled, email_community_updates_enabled,
              updated_at
            ) VALUES (
              ${suppressedUserId}, ${normalized.eventType}, ${nowIso},
              false, false, false, ${nowIso}
            )
            ON CONFLICT (user_id) DO UPDATE SET
              email_suppressed_reason = ${normalized.eventType},
              email_suppressed_at = ${nowIso},
              email_daily_reminder_enabled = false,
              email_announcements_enabled = false,
              email_community_updates_enabled = false,
              updated_at = ${nowIso}
          `;
        }
      }

      return { matched, duplicate, updatedQueueId, suppressedUserId };
    });

    return {
      ok: true,
      eventType: normalized.eventType,
      matched: result.matched,
      duplicate: result.duplicate,
      updatedQueueId: result.updatedQueueId,
      suppressedUserId: result.suppressedUserId,
    };
  });
}

