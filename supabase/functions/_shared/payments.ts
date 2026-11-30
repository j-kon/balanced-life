import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { hmacHex, safeEqualStrings } from "./crypto.ts";
import { HttpError } from "./http.ts";
import { addCalendarMonths, computeEntitlementWindow } from "./access.ts";
import { enqueueEmail, renderEmailTemplate } from "./email.ts";

export type PaystackInitResult = {
  reference: string;
  authorizationUrl: string;
};

export type PaystackVerifyResult = {
  reference: string;
  status: "succeeded" | "failed" | "abandoned" | "pending";
  amountKobo: number;
  currency: string;
  providerTransactionId: string;
  paidAt: string;
};

export function verifyPaystackWebhookSignature(
  config: EdgeEnvConfig,
  rawBody: string,
  signature: string | null,
): boolean {
  if (!config.paystack.webhookSecret || !signature) return false;
  const expected = hmacHex("sha512", config.paystack.webhookSecret, rawBody);
  return safeEqualStrings(expected, signature);
}

export async function initializePaystackTransaction(
  config: EdgeEnvConfig,
  input: {
    email: string;
    amountKobo: number;
    reference: string;
    callbackUrl: string;
    metadata: Record<string, unknown>;
  },
): Promise<PaystackInitResult> {
  if (!config.paystack.configured) {
    throw new HttpError(
      503,
      "Online payment processing via Paystack is not configured in this environment. Set PAYSTACK_SECRET_KEY to enable live or test transactions, or grant complimentary access from the administrator dashboard.",
    );
  }
  if (input.amountKobo <= 0) {
    throw new HttpError(400, "Invalid payment amount.");
  }

  const res = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.paystack.secretKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      email: input.email,
      amount: input.amountKobo,
      currency: "NGN",
      reference: input.reference,
      callback_url: input.callbackUrl,
      metadata: input.metadata,
    }),
  });
  const payload = (await res.json().catch(() => ({}))) as {
    status?: boolean;
    message?: string;
    data?: { authorization_url?: string; reference?: string };
  };
  if (!res.ok || !payload.status || !payload.data?.authorization_url) {
    throw new HttpError(
      502,
      payload.message || "Could not initialize Paystack payment session.",
    );
  }
  return {
    reference: payload.data.reference || input.reference,
    authorizationUrl: payload.data.authorization_url,
  };
}

export async function verifyPaystackTransaction(
  config: EdgeEnvConfig,
  reference: string,
): Promise<PaystackVerifyResult> {
  if (!config.paystack.configured) {
    throw new HttpError(
      503,
      "Online payment processing via Paystack is not configured in this environment.",
    );
  }
  const res = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    {
      method: "GET",
      headers: { Authorization: `Bearer ${config.paystack.secretKey}` },
    },
  );
  const payload = (await res.json().catch(() => ({}))) as {
    status?: boolean;
    message?: string;
    data?: {
      id?: number | string;
      reference?: string;
      status?: string;
      amount?: number;
      currency?: string;
      paid_at?: string;
    };
  };
  if (!res.ok || !payload.status || !payload.data) {
    throw new HttpError(
      502,
      payload.message || "Unable to verify payment with Paystack.",
    );
  }
  const raw = String(payload.data.status || "").toLowerCase();
  const status: PaystackVerifyResult["status"] =
    raw === "success"
      ? "succeeded"
      : raw === "failed"
        ? "failed"
        : raw === "abandoned"
          ? "abandoned"
          : "pending";
  return {
    reference: payload.data.reference || reference,
    status,
    amountKobo: Number(payload.data.amount) || 0,
    currency: String(payload.data.currency || "NGN").toUpperCase(),
    providerTransactionId: String(payload.data.id || ""),
    paidAt: payload.data.paid_at || new Date().toISOString(),
  };
}

/**
 * Transactional, idempotent digital-edition payment settlement.
 * Locks the digital_purchases row FOR UPDATE so concurrent callbacks + webhooks
 * never grant duplicate entitlements or double-extend renewal periods.
 */
export async function settleDigitalPurchaseTransactionally(
  sql: SqlClient,
  reference: string,
  verification: PaystackVerifyResult,
) {
  return await sql.begin(async (tx) => {
    const rows = await tx`
      SELECT * FROM public.digital_purchases
      WHERE reference = ${reference}
      FOR UPDATE
    `;
    const purchase = rows[0];
    if (!purchase) {
      throw new HttpError(404, "Digital purchase reference not found.");
    }
    if (purchase.status === "succeeded") {
      const ents = await tx`
        SELECT * FROM public.digital_entitlements
        WHERE user_id = ${Number(purchase.user_id)}
        ORDER BY id DESC LIMIT 1
      `;
      return { replayed: true, purchase, entitlement: ents[0] || null };
    }

    const nowIso = new Date().toISOString();
    if (verification.status !== "succeeded") {
      const [updated] = await tx`
        UPDATE public.digital_purchases
        SET status = ${verification.status},
            provider_transaction_id = ${verification.providerTransactionId || null},
            updated_at = ${nowIso}
        WHERE id = ${Number(purchase.id)}
        RETURNING *
      `;
      return { replayed: false, purchase: updated, entitlement: null };
    }

    if (
      verification.amountKobo < Number(purchase.amount_kobo) ||
      verification.currency !== String(purchase.currency || "NGN").toUpperCase()
    ) {
      throw new HttpError(409, "Verified payment amount or currency mismatch.");
    }

    const userId = Number(purchase.user_id);
    const durationMonths = Math.max(1, Number(purchase.duration_months) || 12);
    const existingEnts = await tx`
      SELECT * FROM public.digital_entitlements
      WHERE user_id = ${userId} AND status <> 'revoked'
      ORDER BY id DESC LIMIT 1
      FOR UPDATE
    `;
    const currentEnt = existingEnts[0];
    const paidDate = new Date(verification.paidAt || nowIso);

    let startsAt: string;
    let expiresAt: string;
    let entitlement;

    const isRenewal = Boolean(currentEnt && String(currentEnt.expires_at) > nowIso);

    if (isRenewal) {
      startsAt = String(currentEnt.starts_at);
      expiresAt = addCalendarMonths(
        new Date(String(currentEnt.expires_at)),
        durationMonths,
      ).toISOString();
      [entitlement] = await tx`
        UPDATE public.digital_entitlements
        SET expires_at = ${expiresAt},
            purchase_id = ${Number(purchase.id)},
            status = 'active',
            renewal_count = renewal_count + 1,
            updated_at = ${nowIso}
        WHERE id = ${Number(currentEnt.id)}
        RETURNING *
      `;
    } else {
      const win = computeEntitlementWindow(paidDate, durationMonths);
      startsAt = win.startsAt;
      expiresAt = win.expiresAt;
      [entitlement] = await tx`
        INSERT INTO public.digital_entitlements (
          user_id, purchase_id, edition_year, access_type, access_scope,
          status, starts_at, expires_at, duration_months, renewal_count,
          legacy_persistent, legacy_review_required, grant_reason, granted_at, updated_at
        ) VALUES (
          ${userId}, ${Number(purchase.id)}, 2027, 'paid', 'edition_2027',
          'active',
          ${startsAt}, ${expiresAt}, ${durationMonths}, 0,
          false, false, '', ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;
    }

    const [updatedPurchase] = await tx`
      UPDATE public.digital_purchases
      SET status = 'succeeded',
          provider_transaction_id = ${verification.providerTransactionId || null},
          period_start_at = ${startsAt},
          period_end_at = ${expiresAt},
          verified_at = ${nowIso},
          updated_at = ${nowIso}
      WHERE id = ${Number(purchase.id)}
      RETURNING *
    `;

    return { replayed: false, purchase: updatedPurchase, entitlement, isRenewal };
  }).then(async (settled) => {
    if (!settled.replayed && settled.entitlement && settled.purchase?.status === "succeeded") {
      const userId = Number(settled.purchase.user_id);
      const [user] = await sql`SELECT id, name, email FROM public.users WHERE id = ${userId} LIMIT 1`;
      if (user?.email) {
        const templateKey = settled.isRenewal ? "online_access_renewed" : "online_access_confirmed";
        const rendered = renderEmailTemplate(templateKey, {
          name: String(user.name || "Reader"),
          expiresAt: String(settled.entitlement.expires_at || "").slice(0, 10),
          reference: String(settled.purchase.reference || reference),
          amount: `₦${Math.round(Number(settled.purchase.amount_kobo || 0) / 100).toLocaleString("en-NG")}`,
        });
        await enqueueEmail(sql, {
          userId,
          recipientEmail: String(user.email),
          recipientName: String(user.name || ""),
          templateKey,
          channelKind: "transactional",
          subject: rendered.subject,
          htmlBody: rendered.html,
          textBody: rendered.text,
          idempotencyKey: `digital-settled:${Number(settled.purchase.id)}:${templateKey}`,
        });
      }
    }
    return {
      replayed: settled.replayed,
      purchase: settled.purchase,
      entitlement: settled.entitlement,
    };
  });
}

/**
 * Transactional, idempotent printed-order payment settlement with atomic stock deduction.
 */
export async function settlePrintedOrderTransactionally(
  sql: SqlClient,
  reference: string,
  verification: PaystackVerifyResult,
) {
  return await sql.begin(async (tx) => {
    const rows = await tx`
      SELECT * FROM public.printed_orders
      WHERE payment_reference = ${reference}
      FOR UPDATE
    `;
    const order = rows[0];
    if (!order) {
      throw new HttpError(404, "Printed order payment reference not found.");
    }
    if (order.payment_status === "paid") {
      return { replayed: true, order };
    }
    const nowIso = new Date().toISOString();
    if (verification.status !== "succeeded") {
      const [updated] = await tx`
        UPDATE public.printed_orders
        SET payment_status = ${verification.status === "pending" ? "pending" : "failed"},
            provider_transaction_id = ${verification.providerTransactionId || null},
            updated_at = ${nowIso}
        WHERE id = ${Number(order.id)}
        RETURNING *
      `;
      return { replayed: false, order: updated };
    }

    const expectedTotal = Number(order.final_total_kobo ?? order.subtotal_kobo);
    if (verification.amountKobo < expectedTotal) {
      throw new HttpError(409, "Verified payment amount is less than order total.");
    }

    const [updatedOrder] = await tx`
      UPDATE public.printed_orders
      SET payment_status = 'paid',
          fulfillment_status = CASE
            WHEN fulfillment_status IN ('new', 'awaiting_delivery_quotation', 'awaiting_payment')
            THEN 'processing'
            ELSE fulfillment_status
          END,
          provider_transaction_id = ${verification.providerTransactionId || null},
          paid_at = ${nowIso},
          updated_at = ${nowIso}
      WHERE id = ${Number(order.id)}
      RETURNING *
    `;

    await tx`SELECT public.deduct_printed_book_stock_if_available(${Number(order.id)})`;

    return { replayed: false, order: updatedOrder };
  }).then(async (settled) => {
    if (!settled.replayed && settled.order?.payment_status === "paid" && settled.order?.email) {
      const rendered = renderEmailTemplate("printed_payment_confirmed", {
        name: String(settled.order.full_name || "Reader"),
        orderNumber: String(settled.order.order_number || ""),
        amount: `₦${Math.round(Number(settled.order.final_total_kobo ?? settled.order.subtotal_kobo ?? 0) / 100).toLocaleString("en-NG")}`,
        paymentMethod: "Paystack",
      });
      await enqueueEmail(sql, {
        userId: settled.order.user_id ? Number(settled.order.user_id) : null,
        recipientEmail: String(settled.order.email),
        recipientName: String(settled.order.full_name || ""),
        templateKey: "printed_payment_confirmed",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `printed-payment-confirmed:${Number(settled.order.id)}`,
      });
    }
    return settled;
  });
}

