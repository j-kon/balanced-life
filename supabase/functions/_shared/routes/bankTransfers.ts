import { z } from "zod";
import type { SqlClient } from "../db.ts";
import { EdgeRouter, HttpError } from "../http.ts";
import {
  logAdminAudit,
  requireAdminPermission,
  requireOwner,
  requireUser,
} from "../auth.ts";
import { tokenHash } from "../crypto.ts";
import { isBankTransferAllowedForUser } from "../config.ts";
import { getAppSettings } from "../settings.ts";
import {
  cancelIncompleteBankTransfer,
  formatBankAccount,
  formatBankTransferPayment,
  importAndReconcileBankStatementCsv,
  initiateBankTransfer,
  issueBulkOrderAccessToken,
  pruneExpiredBankTransferReceipts,
  reviewBankTransferAction,
  submitBankTransferProof,
  verifyAndActivateBankTransfer,
  verifyBulkOrderAccess,
} from "../bankTransfers.ts";

export function registerBankTransferRoutes(router: EdgeRouter, sql: SqlClient) {
  // --- Public / Customer Bank Transfer Configuration & Checkout ---

  router.get("/api/v1/bank-transfers/config", async (ctx) => {
    const [settings, accounts] = await Promise.all([
      getAppSettings(sql),
      sql`
        SELECT * FROM public.bank_accounts
        WHERE enabled = true AND currency = 'NGN'
        ORDER BY is_default DESC, id ASC
      `,
    ]);
    const allowed = isBankTransferAllowedForUser(ctx.config, ctx.user);
    const effectiveEnabled = Boolean(
      settings.bankTransferEnabled && accounts.length > 0 && allowed,
    );
    return {
      enabled: effectiveEnabled,
      bankTransferEnabled: effectiveEnabled,
      digitalPriceKobo: settings.digitalEditionPriceKobo || 350000,
      printedPriceKobo: settings.hardcoverPriceKobo || 500000,
      accounts: effectiveEnabled ? accounts.map(formatBankAccount) : [],
      verificationNotice:
        "Bank transfer verification is not instant. Access or order fulfillment is activated once our finance team confirms cleared funds in our bank account.",
    };
  });

  router.post("/api/v1/bank-transfers/initiate", async (ctx) => {
    if (!isBankTransferAllowedForUser(ctx.config, ctx.user)) {
      throw new HttpError(
        403,
        "Direct bank transfer checkout is currently restricted to authorized test accounts.",
      );
    }
    const data = z
      .object({
        orderKind: z.enum(["digital_edition", "printed_order", "bulk_order"]),
        printedOrderId: z.coerce.number().int().positive().optional(),
        printedOrderToken: z.string().trim().max(200).optional(),
        bulkOrderId: z.coerce.number().int().positive().optional(),
        bulkOrderToken: z.string().trim().max(200).optional(),
        customerName: z.string().trim().max(120).optional(),
        customerEmail: z.email().max(254).optional(),
        currency: z.enum(["NGN", "USD", "GBP"]).default("NGN"),
      })
      .parse(ctx.body);

    return await initiateBankTransfer(sql, {
      orderKind: data.orderKind,
      userId: ctx.user?.id ?? null,
      customerName: ctx.user?.name || data.customerName || "Reader",
      customerEmail: ctx.user?.email || data.customerEmail || "",
      printedOrderId: data.printedOrderId,
      printedOrderToken: data.printedOrderToken,
      bulkOrderId: data.bulkOrderId,
      bulkOrderToken: data.bulkOrderToken,
      currency: data.currency,
    });
  });

  router.post("/api/v1/bank-transfers/:id/submit", async (ctx) => {
    if (!isBankTransferAllowedForUser(ctx.config, ctx.user)) {
      throw new HttpError(
        403,
        "Direct bank transfer checkout is currently restricted to authorized test accounts.",
      );
    }
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        senderName: z.string().trim().min(2).max(120),
        senderBank: z.string().trim().max(120).default(""),
        amountKobo: z.coerce.number().int().positive().max(100_000_000_000),
        transactionReference: z.string().trim().max(120).default(""),
        transferDate: z.string().trim().min(4).max(64),
        customerNote: z.string().trim().max(1000).optional(),
        printedOrderToken: z.string().trim().max(200).optional(),
        bulkOrderToken: z.string().trim().max(200).optional(),
        receipt: z
          .object({
            fileName: z.string().trim().min(1).max(140),
            mimeType: z.string().trim().min(3).max(80),
            contentBase64: z.string().min(16).max(3_200_000),
          })
          .nullable()
          .optional(),
      })
      .parse(ctx.body);

    return await submitBankTransferProof(sql, {
      paymentId,
      userId: ctx.user?.id ?? null,
      printedOrderToken: data.printedOrderToken,
      bulkOrderToken: data.bulkOrderToken,
      ip: ctx.ip,
      senderName: data.senderName,
      senderBank: data.senderBank,
      submittedAmountKobo: data.amountKobo,
      transactionReference: data.transactionReference,
      transferDate: data.transferDate,
      customerNote: data.customerNote,
      receipt: data.receipt ?? null,
    });
  });

  router.post("/api/v1/bank-transfers/:id/cancel", async (ctx) => {
    const user = requireUser(ctx);
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        reason: z.string().trim().max(240).optional(),
      })
      .parse(ctx.body || {});
    return await cancelIncompleteBankTransfer(sql, {
      paymentId,
      userId: user.id,
      userEmail: user.email,
      reason: data.reason,
    });
  });

  // Guest-capable order-scoped bank transfer status lookup (strictly requires ownership or expiring token)
  router.get("/api/v1/bank-transfers/order-status", async (ctx) => {
    const orderKind = (ctx.query.get("orderKind") || "").trim();
    const orderId = z.coerce.number().int().positive().parse(ctx.query.get("orderId"));
    const token = (ctx.query.get("token") || "").trim();
    const nowIso = new Date().toISOString();

    if (orderKind === "printed_order") {
      const [order] = await sql`SELECT * FROM public.printed_orders WHERE id = ${orderId} LIMIT 1`;
      if (!order) throw new HttpError(404, "Printed order not found.");
      const isOwner = Boolean(ctx.user && order.user_id && Number(order.user_id) === ctx.user.id);
      const validToken = token
        ? (
            await sql`
              SELECT 1 FROM public.printed_order_access_tokens
              WHERE token_hash = ${tokenHash(token)}
                AND order_id = ${orderId}
                AND expires_at > ${nowIso}
              LIMIT 1
            `
          ).length > 0
        : false;
      if (!isOwner && !validToken) {
        throw new HttpError(403, "Order ownership or a valid order access token is required.");
      }
      const rows = await sql`
        SELECT p.*, ba.bank_name, ba.account_name, ba.account_number, ba.currency AS ba_currency,
               ba.is_default, ba.enabled AS ba_enabled, ba.instructions
        FROM public.bank_transfer_payments p
        INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
        WHERE p.printed_order_id = ${orderId}
        ORDER BY p.id DESC
        LIMIT 10
      `;
      return {
        items: rows.map((r) =>
          formatBankTransferPayment(r, {
            id: r.bank_account_id,
            bank_name: r.bank_name,
            account_name: r.account_name,
            account_number: r.account_number,
            currency: r.ba_currency,
            is_default: r.is_default,
            enabled: r.ba_enabled,
            instructions: r.instructions,
            updated_at: r.updated_at,
          }),
        ),
      };
    }

    if (orderKind === "bulk_order") {
      const [bulk] = await sql`SELECT * FROM public.bulk_orders WHERE id = ${orderId} LIMIT 1`;
      if (!bulk) throw new HttpError(404, "Bulk order not found.");
      const authorized = await verifyBulkOrderAccess(sql, bulk, ctx.user?.id ?? null, token);
      if (!authorized) {
        throw new HttpError(403, "Bulk order ownership or a valid expiring bulk order access token is required.");
      }
      const rows = await sql`
        SELECT p.*, ba.bank_name, ba.account_name, ba.account_number, ba.currency AS ba_currency,
               ba.is_default, ba.enabled AS ba_enabled, ba.instructions
        FROM public.bank_transfer_payments p
        INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
        WHERE p.bulk_order_id = ${orderId}
        ORDER BY p.id DESC
        LIMIT 10
      `;
      return {
        bulkOrder: {
          id: Number(bulk.id),
          organizationName: String(bulk.organization_name || ""),
          contactName: String(bulk.contact_name || ""),
          quantity: Number(bulk.quantity || 0),
          status: String(bulk.status || "new"),
          quotedTotalKobo: bulk.quoted_total_kobo !== null ? Number(bulk.quoted_total_kobo) : null,
          agreedTotalKobo: bulk.agreed_total_kobo !== null ? Number(bulk.agreed_total_kobo) : null,
          quotationSummary: String(bulk.quotation_summary || ""),
        },
        items: rows.map((r) =>
          formatBankTransferPayment(r, {
            id: r.bank_account_id,
            bank_name: r.bank_name,
            account_name: r.account_name,
            account_number: r.account_number,
            currency: r.ba_currency,
            is_default: r.is_default,
            enabled: r.ba_enabled,
            instructions: r.instructions,
            updated_at: r.updated_at,
          }),
        ),
      };
    }

    throw new HttpError(400, "orderKind must be 'printed_order' or 'bulk_order'.");
  });

  router.get("/api/v1/me/bulk-orders", async (ctx) => {
    const user = requireUser(ctx);
    const rows = await sql`
      SELECT id, contact_name, organization_name, organization_type, quantity,
             preferred_format, delivery_location, status, unit_price_kobo,
             quoted_total_kobo, agreed_total_kobo, quotation_summary,
             fulfillment_status, created_at, updated_at
      FROM public.bulk_orders
      WHERE user_id = ${user.id}
      ORDER BY id DESC
      LIMIT 25
    `;
    return {
      items: rows.map((r) => ({
        id: Number(r.id),
        contactName: String(r.contact_name || ""),
        organizationName: String(r.organization_name || ""),
        organizationType: String(r.organization_type || "other"),
        quantity: Number(r.quantity || 0),
        preferredFormat: String(r.preferred_format || "printed"),
        deliveryLocation: String(r.delivery_location || ""),
        status: String(r.status || "new"),
        unitPriceKobo: Number(r.unit_price_kobo || 0),
        quotedTotalKobo: r.quoted_total_kobo !== null ? Number(r.quoted_total_kobo) : null,
        agreedTotalKobo: r.agreed_total_kobo !== null ? Number(r.agreed_total_kobo) : null,
        quotationSummary: String(r.quotation_summary || ""),
        fulfillmentStatus: String(r.fulfillment_status || "pending"),
        createdAt: String(r.created_at || ""),
      })),
    };
  });

  router.get("/api/v1/me/bank-transfers", async (ctx) => {
    const user = requireUser(ctx);
    const rows = await sql`
      SELECT p.*,
             ba.bank_name, ba.account_name, ba.account_number, ba.currency AS ba_currency,
             ba.is_default, ba.enabled AS ba_enabled, ba.instructions
      FROM public.bank_transfer_payments p
      INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
      WHERE p.user_id = ${user.id}
      ORDER BY p.id DESC
      LIMIT 50
    `;
    return {
      items: rows.map((r) =>
        formatBankTransferPayment(r, {
          id: r.bank_account_id,
          bank_name: r.bank_name,
          account_name: r.account_name,
          account_number: r.account_number,
          currency: r.ba_currency,
          is_default: r.is_default,
          enabled: r.ba_enabled,
          instructions: r.instructions,
          updated_at: r.updated_at,
        }),
      ),
    };
  });

  router.get("/api/v1/bank-transfers/:id/receipt", async (ctx) => {
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const token = (ctx.query.get("token") || "").trim();
    const [payment] = await sql`
      SELECT p.*, ba.bank_name, ba.account_name, ba.account_number
      FROM public.bank_transfer_payments p
      INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
      WHERE p.id = ${paymentId}
      LIMIT 1
    `;
    if (!payment) throw new HttpError(404, "Payment record not found.");

    const isAdmin = Boolean(ctx.admin && ctx.admin.mfaVerified);
    const isOwner = Boolean(ctx.user && payment.user_id && Number(payment.user_id) === ctx.user.id);
    let validOrderToken = false;
    if (!isAdmin && !isOwner && token) {
      if (payment.printed_order_id) {
        validOrderToken =
          (
            await sql`
              SELECT 1 FROM public.printed_order_access_tokens
              WHERE token_hash = ${tokenHash(token)}
                AND order_id = ${Number(payment.printed_order_id)}
                AND expires_at > ${new Date().toISOString()}
              LIMIT 1
            `
          ).length > 0;
      } else if (payment.bulk_order_id) {
        validOrderToken =
          (
            await sql`
              SELECT 1 FROM public.bulk_order_access_tokens
              WHERE token_hash = ${tokenHash(token)}
                AND bulk_order_id = ${Number(payment.bulk_order_id)}
                AND expires_at > ${new Date().toISOString()}
              LIMIT 1
            `
          ).length > 0;
      }
    }
    if (!isAdmin && !isOwner && !validOrderToken) {
      throw new HttpError(403, "Unauthorized to view this payment receipt.");
    }
    if (!["verified", "access_activated"].includes(String(payment.status))) {
      throw new HttpError(400, "Official receipt is only available after payment verification.");
    }

    return {
      receipt: {
        receiptNumber: String(payment.receipt_number || ""),
        paymentReference: String(payment.payment_reference || ""),
        orderKind: String(payment.order_kind),
        customerName: String(payment.customer_name || ""),
        customerEmail: String(payment.customer_email || ""),
        amountKobo: Number(payment.verified_amount_kobo || payment.expected_amount_kobo),
        currency: String(payment.currency || "NGN"),
        bankName: String(payment.bank_name || ""),
        accountName: String(payment.account_name || ""),
        senderName: String(payment.sender_name || ""),
        senderBank: String(payment.sender_bank || ""),
        transactionReference: String(payment.confirmed_bank_tx_ref || payment.transaction_reference || ""),
        verifiedAt: String(payment.verified_at || ""),
        activatedAt: String(payment.activated_at || ""),
        publisher: "Cossy Teens Consult Enterprises · Abuja, Nigeria",
      },
    };
  });

  // --- Admin Bank Accounts (Owner + MFA Required) ---

  router.get("/api/v1/admin/bank-accounts", async (ctx) => {
    requireAdminPermission(ctx, "payments.read");
    const [accounts, audits] = await Promise.all([
      sql`SELECT * FROM public.bank_accounts ORDER BY is_default DESC, id ASC`,
      sql`SELECT * FROM public.bank_account_audit_logs ORDER BY id DESC LIMIT 50`,
    ]);
    return {
      accounts: accounts.map(formatBankAccount),
      auditLogs: audits,
    };
  });

  router.patch("/api/v1/admin/bank-accounts/:id", async (ctx) => {
    const owner = requireOwner(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        bankName: z.string().trim().min(2).max(120).optional(),
        accountName: z.string().trim().min(2).max(160).optional(),
        accountNumber: z.string().trim().min(6).max(32).optional(),
        enabled: z.boolean().optional(),
        isDefault: z.boolean().optional(),
        instructions: z.string().trim().max(1000).optional(),
      })
      .parse(ctx.body || {});
    const nowIso = new Date().toISOString();

    const updated = await sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT * FROM public.bank_accounts WHERE id = ${id} FOR UPDATE
      `;
      if (!existing) throw new HttpError(404, "Bank account not found.");

      const identityChanging =
        (data.bankName !== undefined && data.bankName !== String(existing.bank_name)) ||
        (data.accountName !== undefined && data.accountName !== String(existing.account_name)) ||
        (data.accountNumber !== undefined && data.accountNumber !== String(existing.account_number));

      if (identityChanging) {
        const [refs] = await tx`
          SELECT (
            EXISTS (SELECT 1 FROM public.bank_transfer_payments WHERE bank_account_id = ${id} LIMIT 1)
            OR EXISTS (SELECT 1 FROM public.bank_transaction_allocations WHERE bank_account_id = ${id} LIMIT 1)
            OR EXISTS (SELECT 1 FROM public.bank_statement_imports WHERE bank_account_id = ${id} LIMIT 1)
          ) AS is_referenced
        `;
        if (refs?.is_referenced) {
          throw new HttpError(
            409,
            "Cannot modify bank name, account name, or account number while payment, allocation, or statement records reference this account. Use POST /api/v1/admin/bank-accounts/:id/replace to create a versioned replacement account.",
          );
        }
      }

      const [next] = await tx`
        UPDATE public.bank_accounts
        SET bank_name = COALESCE(${data.bankName ?? null}, bank_name),
            account_name = COALESCE(${data.accountName ?? null}, account_name),
            account_number = COALESCE(${data.accountNumber ?? null}, account_number),
            enabled = COALESCE(${data.enabled ?? null}, enabled),
            is_default = COALESCE(${data.isDefault ?? null}, is_default),
            instructions = COALESCE(${data.instructions ?? null}, instructions),
            updated_by_admin_id = ${owner.id},
            updated_at = ${nowIso}
        WHERE id = ${id}
        RETURNING *
      `;

      await tx`
        INSERT INTO public.bank_account_audit_logs (
          bank_account_id, admin_id, actor_email, action, previous_state, next_state, created_at
        ) VALUES (
          ${id}, ${owner.id}, ${owner.email}, 'updated_bank_account',
          ${JSON.stringify(formatBankAccount(existing))},
          ${JSON.stringify(formatBankAccount(next))},
          ${nowIso}
        )
      `;
      return next;
    });

    await logAdminAudit(sql, owner, `Updated bank account #${id} (${String(updated.currency)})`, "bank_account", id);
    return { account: formatBankAccount(updated) };
  });

  // Versioned Bank Account Replacement (Owner + MFA Required; preserves historical account identity)
  router.post("/api/v1/admin/bank-accounts/:id/replace", async (ctx) => {
    const owner = requireOwner(ctx);
    const id = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        bankName: z.string().trim().min(2).max(120),
        accountName: z.string().trim().min(2).max(160),
        accountNumber: z.string().trim().min(6).max(32),
        enabled: z.boolean().default(false),
        isDefault: z.boolean().default(true),
        instructions: z.string().trim().max(1000).optional(),
      })
      .parse(ctx.body || {});
    const nowIso = new Date().toISOString();

    const result = await sql.begin(async (tx) => {
      const [existing] = await tx`
        SELECT * FROM public.bank_accounts WHERE id = ${id} FOR UPDATE
      `;
      if (!existing) throw new HttpError(404, "Bank account not found.");

      const [disabledOld] = await tx`
        UPDATE public.bank_accounts
        SET enabled = false,
            is_default = false,
            updated_by_admin_id = ${owner.id},
            updated_at = ${nowIso}
        WHERE id = ${id}
        RETURNING *
      `;

      const [maxVer] = await tx`
        SELECT COALESCE(MAX(version), 0)::int AS max_version
        FROM public.bank_accounts
        WHERE currency = ${String(existing.currency)}
          AND account_number = ${data.accountNumber}
      `;
      const nextVersion = Math.max(Number(existing.version || 1) + 1, Number(maxVer?.max_version || 0) + 1);

      const [replacement] = await tx`
        INSERT INTO public.bank_accounts (
          bank_name, account_name, account_number, currency, version,
          replaces_bank_account_id, is_default, enabled, instructions,
          updated_by_admin_id, created_at, updated_at
        ) VALUES (
          ${data.bankName}, ${data.accountName}, ${data.accountNumber},
          ${String(existing.currency)}, ${nextVersion}, ${id},
          ${data.isDefault}, ${data.enabled},
          ${data.instructions ?? String(existing.instructions || "")},
          ${owner.id}, ${nowIso}, ${nowIso}
        )
        RETURNING *
      `;

      await tx`
        INSERT INTO public.bank_account_audit_logs (
          bank_account_id, admin_id, actor_email, action, previous_state, next_state, created_at
        ) VALUES (
          ${Number(replacement.id)}, ${owner.id}, ${owner.email}, 'replaced_bank_account',
          ${JSON.stringify(formatBankAccount(existing))},
          ${JSON.stringify(formatBankAccount(replacement))},
          ${nowIso}
        )
      `;

      return { previousAccount: formatBankAccount(disabledOld), account: formatBankAccount(replacement) };
    });

    await logAdminAudit(
      sql,
      owner,
      `Created versioned replacement bank account #${result.account.id} (v${result.account.version}) replacing #${id}`,
      "bank_account",
      result.account.id,
    );
    return result;
  });

  // --- Admin Bulk Order Access Token Issuance ---

  router.post("/api/v1/admin/bulk-orders/:id/access-token", async (ctx) => {
    const admin = requireAdminPermission(ctx, "bulk_orders.write");
    const bulkOrderId = z.coerce.number().int().positive().parse(ctx.params.id);
    const [bulk] = await sql`SELECT id FROM public.bulk_orders WHERE id = ${bulkOrderId} LIMIT 1`;
    if (!bulk) throw new HttpError(404, "Bulk order not found.");
    const issued = await issueBulkOrderAccessToken(sql, bulkOrderId);
    await logAdminAudit(sql, admin, `Issued expiring access token for bulk order #${bulkOrderId}`, "bulk_order", bulkOrderId);
    return issued;
  });

  // --- Admin Payment Verification Queue, Receipt Preview, Retention & Actions ---

  router.get("/api/v1/admin/bank-transfers", async (ctx) => {
    requireAdminPermission(ctx, "payments.read");
    const status = (ctx.query.get("status") || "").trim();
    const search = (ctx.query.get("search") || "").trim().toLowerCase();

    const rows = status && status !== "all"
      ? await sql`
          SELECT p.*, ba.bank_name, ba.account_name, ba.account_number, ba.currency AS ba_currency,
                 ba.is_default, ba.enabled AS ba_enabled, ba.instructions
          FROM public.bank_transfer_payments p
          INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
          WHERE p.status = ${status}
          ORDER BY p.id DESC
          LIMIT 200
        `
      : await sql`
          SELECT p.*, ba.bank_name, ba.account_name, ba.account_number, ba.currency AS ba_currency,
                 ba.is_default, ba.enabled AS ba_enabled, ba.instructions
          FROM public.bank_transfer_payments p
          INNER JOIN public.bank_accounts ba ON ba.id = p.bank_account_id
          ORDER BY p.id DESC
          LIMIT 200
        `;

    const txRefCounts = new Map<string, number>();
    const receiptHashCounts = new Map<string, number>();
    for (const r of rows) {
      const tr = String(r.normalized_tx_ref || "");
      const rh = String(r.receipt_sha256 || "");
      if (tr) txRefCounts.set(tr, (txRefCounts.get(tr) || 0) + 1);
      if (rh) receiptHashCounts.set(rh, (receiptHashCounts.get(rh) || 0) + 1);
    }

    const filtered = rows
      .filter((r) => {
        if (!search) return true;
        const hay = `${r.payment_reference} ${r.customer_name} ${r.customer_email} ${r.sender_name} ${r.transaction_reference} ${r.confirmed_bank_tx_ref || ""} ${r.receipt_number || ""}`.toLowerCase();
        return hay.includes(search);
      })
      .map((r) => ({
        ...formatBankTransferPayment(r, {
          id: r.bank_account_id,
          bank_name: r.bank_name,
          account_name: r.account_name,
          account_number: r.account_number,
          currency: r.ba_currency,
          is_default: r.is_default,
          enabled: r.ba_enabled,
          instructions: r.instructions,
          updated_at: r.updated_at,
        }),
        duplicateTxRef: Boolean(
          r.normalized_tx_ref && (txRefCounts.get(String(r.normalized_tx_ref)) || 0) > 1,
        ),
        duplicateReceipt: Boolean(
          r.receipt_sha256 && (receiptHashCounts.get(String(r.receipt_sha256)) || 0) > 1,
        ),
      }));

    const [counts, storage] = await Promise.all([
      sql`
        SELECT
          COUNT(*) FILTER (WHERE status IN ('submitted', 'under_verification', 'partial_payment', 'overpayment_review'))::int AS pending_review,
          COUNT(*) FILTER (WHERE status = 'clarification_requested')::int AS awaiting_clarification,
          COUNT(*) FILTER (WHERE status IN ('verified', 'access_activated'))::int AS verified_total,
          COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected_total,
          COUNT(*) FILTER (WHERE status = 'refunded')::int AS refunded_total
        FROM public.bank_transfer_payments
      `,
      sql`
        SELECT COUNT(*)::int AS receipt_count,
               COALESCE(SUM(octet_length(content_base64)), 0)::bigint AS total_bytes
        FROM public.bank_transfer_receipts
      `,
    ]);

    return {
      items: filtered,
      counts: {
        pendingReview: Number(counts[0]?.pending_review || 0),
        awaitingClarification: Number(counts[0]?.awaiting_clarification || 0),
        verifiedTotal: Number(counts[0]?.verified_total || 0),
        rejectedTotal: Number(counts[0]?.rejected_total || 0),
        refundedTotal: Number(counts[0]?.refunded_total || 0),
      },
      storage: {
        receiptCount: Number(storage[0]?.receipt_count || 0),
        totalBytes: Number(storage[0]?.total_bytes || 0),
        limitBytes: 150 * 1024 * 1024,
      },
    };
  });

  router.get("/api/v1/admin/bank-transfers/:id/audit", async (ctx) => {
    requireAdminPermission(ctx, "payments.read");
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const events = await sql`
      SELECT * FROM public.bank_transfer_audit_events
      WHERE payment_id = ${paymentId}
      ORDER BY id ASC
    `;
    return { events };
  });

  router.get("/api/v1/admin/bank-transfers/:id/receipt-file", async (ctx) => {
    requireAdminPermission(ctx, "payments.read");
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const [receipt] = await sql`
      SELECT file_name, mime_type, size_bytes, sha256, content_base64, uploaded_at
      FROM public.bank_transfer_receipts
      WHERE payment_id = ${paymentId}
      LIMIT 1
    `;
    if (!receipt) throw new HttpError(404, "No uploaded receipt found for this payment (or receipt was pruned per retention policy).");
    return {
      fileName: String(receipt.file_name),
      mimeType: String(receipt.mime_type),
      sizeBytes: Number(receipt.size_bytes),
      sha256: String(receipt.sha256),
      dataUrl: `data:${String(receipt.mime_type)};base64,${String(receipt.content_base64)}`,
      uploadedAt: String(receipt.uploaded_at),
    };
  });

  router.post("/api/v1/admin/bank-transfers/prune-receipts", async (ctx) => {
    const owner = requireOwner(ctx);
    const data = z
      .object({
        retentionDays: z.coerce.number().int().min(7).max(3650).default(90),
      })
      .parse(ctx.body || {});
    const res = await pruneExpiredBankTransferReceipts(sql, data.retentionDays);
    await logAdminAudit(
      sql,
      owner,
      `Pruned ${res.prunedCount} bank transfer receipts older than ${data.retentionDays}d (${res.freedBytes} bytes)`,
      "bank_transfer_receipts",
      "retention",
    );
    return res;
  });

  router.post("/api/v1/admin/bank-transfers/:id/verify", async (ctx) => {
    const admin = requireAdminPermission(ctx, "payments.write");
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        fundsReceivedConfirmed: z.boolean(),
        receivingBankAccountId: z.coerce.number().int().positive().optional(),
        confirmedBankTxRef: z.string().trim().max(120).optional(),
        verifiedAmountKobo: z.coerce.number().int().positive().optional(),
        verifiedCurrency: z.string().trim().min(3).max(8).optional(),
        overpaymentApproved: z.boolean().optional(),
        overpaymentHandlingNote: z.string().trim().max(1000).optional(),
        adminNotes: z.string().trim().max(2000).optional(),
        statementLineId: z.coerce.number().int().positive().optional(),
      })
      .parse(ctx.body);

    const res = await verifyAndActivateBankTransfer(sql, ctx.config, {
      paymentId,
      admin,
      fundsReceivedConfirmed: data.fundsReceivedConfirmed,
      receivingBankAccountId: data.receivingBankAccountId,
      confirmedBankTxRef: data.confirmedBankTxRef,
      verifiedAmountKobo: data.verifiedAmountKobo,
      verifiedCurrency: data.verifiedCurrency,
      overpaymentApproved: data.overpaymentApproved,
      overpaymentHandlingNote: data.overpaymentHandlingNote,
      adminNotes: data.adminNotes,
      statementLineId: data.statementLineId,
    });
    await logAdminAudit(
      sql,
      admin,
      `Verified bank transfer #${paymentId} (${res.replayed ? "replayed" : "activated"})`,
      "bank_transfer_payment",
      paymentId,
    );
    return res;
  });

  router.post("/api/v1/admin/bank-transfers/:id/review", async (ctx) => {
    const admin = requireAdminPermission(ctx, "payments.write");
    const paymentId = z.coerce.number().int().positive().parse(ctx.params.id);
    const data = z
      .object({
        action: z.enum(["under_verification", "request_clarification", "reject", "refund"]),
        message: z.string().trim().max(1500).optional(),
        adminNotes: z.string().trim().max(2000).optional(),
        refundTransferConfirmed: z.boolean().optional(),
        refundReference: z.string().trim().max(120).optional(),
      })
      .parse(ctx.body);

    const res = await reviewBankTransferAction(sql, {
      paymentId,
      admin,
      action: data.action,
      message: data.message,
      adminNotes: data.adminNotes,
      refundTransferConfirmed: data.refundTransferConfirmed,
      refundReference: data.refundReference,
    });
    await logAdminAudit(
      sql,
      admin,
      `Bank transfer #${paymentId}: ${data.action}`,
      "bank_transfer_payment",
      paymentId,
    );
    return res;
  });

  // --- Admin CSV Bank Statement Reconciliation ---

  router.get("/api/v1/admin/bank-statements", async (ctx) => {
    requireAdminPermission(ctx, "payments.read");
    const [imports, lines] = await Promise.all([
      sql`
        SELECT i.*, ba.bank_name, ba.account_number, ba.currency
        FROM public.bank_statement_imports i
        INNER JOIN public.bank_accounts ba ON ba.id = i.bank_account_id
        ORDER BY i.id DESC
        LIMIT 30
      `,
      sql`
        SELECT l.*, i.bank_account_id, p.payment_reference AS suggested_payment_reference
        FROM public.bank_statement_lines l
        INNER JOIN public.bank_statement_imports i ON i.id = l.import_id
        LEFT JOIN public.bank_transfer_payments p ON p.id = l.suggested_payment_id
        ORDER BY l.id DESC
        LIMIT 200
      `,
    ]);
    return { imports, lines };
  });

  router.post("/api/v1/admin/bank-statements/import", async (ctx) => {
    const admin = requireAdminPermission(ctx, "payments.write");
    const data = z
      .object({
        bankAccountId: z.coerce.number().int().positive(),
        fileName: z.string().trim().min(1).max(160),
        csvText: z.string().min(10).max(2_500_000),
        dryRun: z.boolean().default(true),
        columnMap: z.object({
          dateColumn: z.string().trim().min(1).max(80),
          creditColumn: z.string().trim().min(1).max(80),
          referenceColumn: z.string().trim().max(80).optional(),
          narrationColumn: z.string().trim().max(80).optional(),
          senderColumn: z.string().trim().max(80).optional(),
        }),
      })
      .parse(ctx.body);

    const result = await importAndReconcileBankStatementCsv(sql, {
      admin,
      bankAccountId: data.bankAccountId,
      fileName: data.fileName,
      csvText: data.csvText,
      dryRun: data.dryRun,
      columnMap: data.columnMap,
    });

    if (!data.dryRun) {
      await logAdminAudit(
        sql,
        admin,
        `Imported bank statement CSV (${data.fileName})`,
        "bank_statement_import",
        undefined,
      );
    }
    return result;
  });

  router.post("/api/v1/admin/bank-statements/lines/:lineId/confirm", async (ctx) => {
    const admin = requireAdminPermission(ctx, "payments.write");
    const lineId = z.coerce.number().int().positive().parse(ctx.params.lineId);
    const data = z
      .object({
        paymentId: z.coerce.number().int().positive(),
        fundsReceivedConfirmed: z.boolean(),
        overpaymentApproved: z.boolean().optional(),
        overpaymentHandlingNote: z.string().trim().max(1000).optional(),
        adminNotes: z.string().trim().max(2000).optional(),
      })
      .parse(ctx.body);

    const res = await verifyAndActivateBankTransfer(sql, ctx.config, {
      paymentId: data.paymentId,
      admin,
      fundsReceivedConfirmed: data.fundsReceivedConfirmed,
      overpaymentApproved: data.overpaymentApproved,
      overpaymentHandlingNote: data.overpaymentHandlingNote,
      adminNotes: data.adminNotes,
      statementLineId: lineId,
    });
    await logAdminAudit(
      sql,
      admin,
      `Allocated statement line #${lineId} to payment #${data.paymentId}`,
      "bank_statement_line",
      lineId,
    );
    return res;
  });
}
