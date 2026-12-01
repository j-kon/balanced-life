import { createHash } from "node:crypto";
import type { EdgeEnvConfig } from "./config.ts";
import type { SqlClient } from "./db.ts";
import { HttpError, type PublicAdmin } from "./http.ts";
import { addCalendarMonths, computeEntitlementWindow } from "./access.ts";
import { newToken, tokenHash } from "./crypto.ts";
import { enqueueEmail, renderEmailTemplate } from "./email.ts";
import { getAppSettings } from "./settings.ts";

export type BankTransferOrderKind = "digital_edition" | "printed_order" | "bulk_order";

export type BankTransferStatus =
  | "awaiting_transfer"
  | "submitted"
  | "under_verification"
  | "clarification_requested"
  | "verified"
  | "access_activated"
  | "partial_payment"
  | "overpayment_review"
  | "rejected"
  | "refunded"
  | "cancelled";

export type StatementMatchClassification =
  | "strong_match"
  | "possible_match"
  | "duplicate_transaction"
  | "amount_mismatch"
  | "unmatched";

const MAX_RECEIPT_BYTES = 2 * 1024 * 1024; // 2 MB private storage limit

export function normalizeTxReference(raw: string): string {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
    .slice(0, 80);
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash("sha256").update(input).digest("hex");
}

export function validateReceiptUpload(input: {
  fileName: string;
  mimeType: string;
  contentBase64: string;
}): {
  fileName: string;
  mimeType: "image/png" | "image/jpeg" | "application/pdf";
  sizeBytes: number;
  sha256: string;
  contentBase64: string;
} {
  const allowed: Array<"image/png" | "image/jpeg" | "application/pdf"> = [
    "image/png",
    "image/jpeg",
    "application/pdf",
  ];
  const mimeType = input.mimeType.trim().toLowerCase() as
    | "image/png"
    | "image/jpeg"
    | "application/pdf";
  if (!allowed.includes(mimeType)) {
    throw new HttpError(400, "Receipt must be a PNG, JPEG, or PDF file.");
  }

  const cleanB64 = input.contentBase64
    .trim()
    .replace(/^data:[^;]+;base64,/, "")
    .replace(/\s+/g, "");
  if (!cleanB64) {
    throw new HttpError(400, "Receipt file content is empty.");
  }

  const buf = Buffer.from(cleanB64, "base64");
  if (buf.length === 0 || buf.length > MAX_RECEIPT_BYTES) {
    throw new HttpError(400, "Receipt file must be between 1 byte and 2 MB.");
  }

  // Strict magic-byte verification (never trust Content-Type or file extension alone)
  const isPng =
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47;
  const isJpeg =
    buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPdf =
    buf.length >= 4 &&
    buf[0] === 0x25 &&
    buf[1] === 0x50 &&
    buf[2] === 0x44 &&
    buf[3] === 0x46;

  if (
    (mimeType === "image/png" && !isPng) ||
    (mimeType === "image/jpeg" && !isJpeg) ||
    (mimeType === "application/pdf" && !isPdf)
  ) {
    throw new HttpError(
      400,
      "Uploaded file contents do not match the declared PNG, JPEG, or PDF format.",
    );
  }

  const safeName = (input.fileName || "receipt")
    .replace(/[^a-zA-Z0-9._-]/g, "_")
    .slice(0, 120);

  return {
    fileName: safeName,
    mimeType,
    sizeBytes: buf.length,
    sha256: sha256Hex(buf),
    contentBase64: buf.toString("base64"),
  };
}

export function formatBankAccount(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    bankName: String(row.bank_name || ""),
    accountName: String(row.account_name || ""),
    accountNumber: String(row.account_number || ""),
    currency: String(row.currency || "NGN") as "NGN" | "USD" | "GBP",
    isDefault: Boolean(row.is_default),
    enabled: Boolean(row.enabled),
    instructions: String(row.instructions || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

export function formatBankTransferPayment(
  row: Record<string, unknown>,
  bankAccount?: Record<string, unknown> | null,
) {
  return {
    id: Number(row.id),
    paymentReference: String(row.payment_reference || ""),
    orderKind: String(row.order_kind || "digital_edition") as BankTransferOrderKind,
    userId: row.user_id ? Number(row.user_id) : null,
    digitalPurchaseId: row.digital_purchase_id ? Number(row.digital_purchase_id) : null,
    printedOrderId: row.printed_order_id ? Number(row.printed_order_id) : null,
    bulkOrderId: row.bulk_order_id ? Number(row.bulk_order_id) : null,
    bankAccountId: Number(row.bank_account_id),
    bankAccount: bankAccount ? formatBankAccount(bankAccount) : undefined,
    customerName: String(row.customer_name || ""),
    customerEmail: String(row.customer_email || ""),
    expectedAmountKobo: Number(row.expected_amount_kobo || 0),
    currency: String(row.currency || "NGN"),
    submittedAmountKobo:
      row.submitted_amount_kobo !== null && row.submitted_amount_kobo !== undefined
        ? Number(row.submitted_amount_kobo)
        : null,
    verifiedAmountKobo:
      row.verified_amount_kobo !== null && row.verified_amount_kobo !== undefined
        ? Number(row.verified_amount_kobo)
        : null,
    status: String(row.status || "awaiting_transfer") as BankTransferStatus,
    senderName: String(row.sender_name || ""),
    senderBank: String(row.sender_bank || ""),
    transactionReference: String(row.transaction_reference || ""),
    transferDate: row.transfer_date ? String(row.transfer_date) : null,
    customerNote: String(row.customer_note || ""),
    submittedAt: row.submitted_at ? String(row.submitted_at) : null,
    submissionCount: Number(row.submission_count || 0),
    hasReceipt: Boolean(row.has_receipt),
    receiptFileName: String(row.receipt_file_name || ""),
    receiptMimeType: String(row.receipt_mime_type || ""),
    receiptSizeBytes: Number(row.receipt_size_bytes || 0),
    receiptUploadedAt: row.receipt_uploaded_at ? String(row.receipt_uploaded_at) : null,
    fundsReceivedConfirmed: Boolean(row.funds_received_confirmed),
    verifiedByAdminId: row.verified_by_admin_id ? Number(row.verified_by_admin_id) : null,
    verifiedAt: row.verified_at ? String(row.verified_at) : null,
    activatedAt: row.activated_at ? String(row.activated_at) : null,
    receiptNumber: row.receipt_number ? String(row.receipt_number) : null,
    adminNotes: String(row.admin_notes || ""),
    clarificationMessage: String(row.clarification_message || ""),
    rejectionReason: String(row.rejection_reason || ""),
    refundedAt: row.refunded_at ? String(row.refunded_at) : null,
    refundReason: String(row.refund_reason || ""),
    createdAt: String(row.created_at || ""),
    updatedAt: String(row.updated_at || ""),
  };
}

/**
 * Initiates a server-priced Direct Bank Transfer checkout.
 * Never trusts client-supplied amounts; requires enabled bank account + bankTransferEnabled setting.
 */
export async function initiateBankTransfer(
  sql: SqlClient,
  params: {
    orderKind: BankTransferOrderKind;
    userId: number | null;
    customerName: string;
    customerEmail: string;
    printedOrderId?: number;
    printedOrderToken?: string;
    bulkOrderId?: number;
    currency?: "NGN" | "USD" | "GBP";
  },
) {
  const settings = await getAppSettings(sql);
  if (!settings.bankTransferEnabled) {
    throw new HttpError(
      403,
      "Direct bank transfer checkout is not yet enabled. Please check back once bank details are confirmed.",
    );
  }

  const currency = params.currency || "NGN";
  const [account] = await sql`
    SELECT * FROM public.bank_accounts
    WHERE currency = ${currency} AND enabled = true
    ORDER BY is_default DESC, id ASC
    LIMIT 1
  `;
  if (!account) {
    throw new HttpError(
      403,
      `No active ${currency} bank account is enabled for direct bank transfer.`,
    );
  }

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");
  const prefix =
    params.orderKind === "digital_edition"
      ? "DIG"
      : params.orderKind === "printed_order"
        ? "PRT"
        : "BLK";
  const paymentReference = `BLT-${prefix}-${dateCompact}-${newToken(3).toUpperCase()}`;

  return await sql.begin(async (tx) => {
    let expectedAmountKobo = 0;
    let digitalPurchaseId: number | null = null;
    let printedOrderId: number | null = null;
    let bulkOrderId: number | null = null;
    let customerName = params.customerName.trim();
    let customerEmail = params.customerEmail.trim().toLowerCase();

    if (params.orderKind === "digital_edition") {
      if (!params.userId) {
        throw new HttpError(401, "Sign in to purchase 2027 digital reading access.");
      }
      if (currency !== "NGN") {
        throw new HttpError(400, "Only NGN pricing is currently approved for digital access.");
      }
      expectedAmountKobo = settings.digitalEditionPriceKobo || 350000;
      const durationMonths = settings.digitalAccessDurationMonths || 12;

      const [purchase] = await tx`
        INSERT INTO public.digital_purchases (
          user_id, product_code, product_name, amount_kobo, currency,
          payment_method, reference, status, duration_months, created_at, updated_at
        ) VALUES (
          ${params.userId}, 'digital_2027',
          'The Balanced Life Devotional — 2027 Digital Edition',
          ${expectedAmountKobo}, ${currency},
          'bank_transfer', ${paymentReference}, 'pending', ${durationMonths}, ${nowIso}, ${nowIso}
        )
        RETURNING id
      `;
      digitalPurchaseId = Number(purchase.id);
    } else if (params.orderKind === "printed_order") {
      if (!params.printedOrderId) {
        throw new HttpError(400, "Printed order ID is required.");
      }
      const [order] = await tx`
        SELECT * FROM public.printed_orders WHERE id = ${params.printedOrderId} FOR UPDATE
      `;
      if (!order) throw new HttpError(404, "Printed order not found.");
      const isOwner = Boolean(params.userId && Number(order.user_id) === params.userId);
      const validToken = params.printedOrderToken
        ? (
            await tx`
              SELECT 1 FROM public.printed_order_access_tokens
              WHERE token_hash = ${tokenHash(params.printedOrderToken)}
                AND order_id = ${Number(order.id)}
                AND expires_at > ${nowIso}
              LIMIT 1
            `
          ).length > 0
        : false;
      if (!isOwner && !validToken) {
        throw new HttpError(403, "Order ownership or access token is required.");
      }
      if (String(order.payment_status) === "paid") {
        throw new HttpError(409, "This printed order has already been paid.");
      }
      if (
        order.final_total_kobo === null ||
        !["customer_approved", "not_required"].includes(String(order.delivery_quote_status))
      ) {
        throw new HttpError(
          400,
          "Delivery quotation must be approved before initiating bank transfer.",
        );
      }
      expectedAmountKobo = Number(order.final_total_kobo);
      printedOrderId = Number(order.id);
      customerName = String(order.full_name || customerName);
      customerEmail = String(order.email || customerEmail).toLowerCase();

      await tx`
        UPDATE public.printed_orders
        SET payment_method = 'bank_transfer',
            payment_reference = ${paymentReference},
            updated_at = ${nowIso}
        WHERE id = ${printedOrderId}
      `;
    } else if (params.orderKind === "bulk_order") {
      if (!params.bulkOrderId) {
        throw new HttpError(400, "Bulk order ID is required.");
      }
      const [bulk] = await tx`
        SELECT * FROM public.bulk_orders WHERE id = ${params.bulkOrderId} FOR UPDATE
      `;
      if (!bulk) throw new HttpError(404, "Bulk order not found.");
      const isOwner =
        (params.userId && Number(bulk.user_id) === params.userId) ||
        (customerEmail && String(bulk.email || "").toLowerCase() === customerEmail);
      if (!isOwner) {
        throw new HttpError(403, "Bulk order access verification failed.");
      }
      const approvedTotal = bulk.agreed_total_kobo ?? bulk.quoted_total_kobo;
      if (
        approvedTotal === null ||
        approvedTotal === undefined ||
        Number(approvedTotal) <= 0 ||
        !["quoted", "approved"].includes(String(bulk.status))
      ) {
        throw new HttpError(
          400,
          "An approved bulk order quotation is required before bank transfer.",
        );
      }
      expectedAmountKobo = Number(approvedTotal);
      bulkOrderId = Number(bulk.id);
      customerName = String(bulk.contact_name || customerName);
      customerEmail = String(bulk.email || customerEmail).toLowerCase();
    }

    const [created] = await tx`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, user_id,
        digital_purchase_id, printed_order_id, bulk_order_id,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, status, created_at, updated_at
      ) VALUES (
        ${paymentReference}, ${params.orderKind}, ${params.userId},
        ${digitalPurchaseId}, ${printedOrderId}, ${bulkOrderId},
        ${Number(account.id)}, ${customerName}, ${customerEmail},
        ${expectedAmountKobo}, ${currency}, 'awaiting_transfer', ${nowIso}, ${nowIso}
      )
      RETURNING *
    `;

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${Number(created.id)}, 'reader', ${params.userId}, ${customerEmail},
        'created', '', 'awaiting_transfer',
        ${`Initiated ${params.orderKind} bank transfer (${currency} ${(expectedAmountKobo / 100).toFixed(2)})`},
        ${nowIso}
      )
    `;

    return {
      payment: formatBankTransferPayment(created, account),
      bankAccount: formatBankAccount(account),
    };
  });
}

/**
 * Customer submits transfer proof ("I have made the transfer").
 * Enforces rate limiting, ownership, magic-byte receipt validation, and duplicate tx_ref detection.
 * NEVER activates access or marks payment as verified.
 */
export async function submitBankTransferProof(
  sql: SqlClient,
  params: {
    paymentId: number;
    userId: number | null;
    printedOrderToken?: string;
    ip: string;
    senderName: string;
    senderBank: string;
    submittedAmountKobo: number;
    transactionReference: string;
    transferDate: string;
    customerNote?: string;
    receipt?: {
      fileName: string;
      mimeType: string;
      contentBase64: string;
    } | null;
  },
) {
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const oneHourAgo = new Date(nowMs - 3600_000).toISOString();
  const ipHash = tokenHash(params.ip || "unknown");
  const actorKey = params.userId ? `user:${params.userId}` : `ip:${ipHash}`;
  const normalizedTxRef = normalizeTxReference(params.transactionReference);
  if (normalizedTxRef.length < 4) {
    throw new HttpError(400, "A valid bank transaction reference or NIP session ID is required.");
  }

  const validatedReceipt = params.receipt ? validateReceiptUpload(params.receipt) : null;

  // Rate limit submissions (max 10/hour per user/IP, advisory-locked)
  const allowed = await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${`btp_submit:${actorKey}`}))`;
    const recent = await tx`
      SELECT id FROM public.bank_transfer_rate_events
      WHERE actor_key = ${actorKey} AND created_at >= ${oneHourAgo}
    `;
    if (recent.length >= 10) return false;
    await tx`
      INSERT INTO public.bank_transfer_rate_events (actor_key, ip_hash, created_at)
      VALUES (${actorKey}, ${ipHash}, ${nowIso})
    `;
    return true;
  });
  if (!allowed) {
    throw new HttpError(429, "Too many payment submissions. Please wait before trying again.");
  }

  return await sql.begin(async (tx) => {
    const [existing] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${params.paymentId} FOR UPDATE
    `;
    if (!existing) throw new HttpError(404, "Bank transfer payment record not found.");

    // Strict ownership verification
    const isOwner = Boolean(params.userId && Number(existing.user_id) === params.userId);
    let validPrintedToken = false;
    if (!isOwner && existing.printed_order_id && params.printedOrderToken) {
      validPrintedToken =
        (
          await tx`
            SELECT 1 FROM public.printed_order_access_tokens
            WHERE token_hash = ${tokenHash(params.printedOrderToken)}
              AND order_id = ${Number(existing.printed_order_id)}
              AND expires_at > ${nowIso}
            LIMIT 1
          `
        ).length > 0;
    }
    if (!isOwner && !validPrintedToken) {
      throw new HttpError(403, "You do not have permission to submit proof for this payment.");
    }

    const currentStatus = String(existing.status);
    if (
      ![
        "awaiting_transfer",
        "clarification_requested",
        "partial_payment",
        "rejected",
      ].includes(currentStatus)
    ) {
      throw new HttpError(
        409,
        `Cannot submit transfer details while payment status is '${currentStatus}'.`,
      );
    }

    // Reject transaction reference if already verified & allocated to another purchase
    const alreadyAllocated = await tx`
      SELECT id, payment_reference FROM public.bank_transfer_payments
      WHERE normalized_tx_ref = ${normalizedTxRef}
        AND status IN ('verified', 'access_activated')
        AND id <> ${params.paymentId}
      LIMIT 1
    `;
    if (alreadyAllocated.length > 0) {
      throw new HttpError(
        409,
        "This bank transaction reference has already been verified for another payment.",
      );
    }

    // Check duplicate receipt hash against other payments
    let duplicateReceiptWarning = false;
    if (validatedReceipt) {
      const dupReceipts = await tx`
        SELECT id FROM public.bank_transfer_payments
        WHERE receipt_sha256 = ${validatedReceipt.sha256}
          AND id <> ${params.paymentId}
        LIMIT 1
      `;
      duplicateReceiptWarning = dupReceipts.length > 0;
    }

    const expectedAmount = Number(existing.expected_amount_kobo);
    let nextStatus: BankTransferStatus = "submitted";
    if (params.submittedAmountKobo < expectedAmount) {
      nextStatus = "partial_payment";
    } else if (params.submittedAmountKobo > expectedAmount) {
      nextStatus = "overpayment_review";
    }

    const [updated] = await tx`
      UPDATE public.bank_transfer_payments
      SET status = ${nextStatus},
          sender_name = ${params.senderName.trim()},
          sender_bank = ${params.senderBank.trim()},
          submitted_amount_kobo = ${params.submittedAmountKobo},
          transaction_reference = ${params.transactionReference.trim()},
          normalized_tx_ref = ${normalizedTxRef},
          transfer_date = ${params.transferDate.trim()},
          customer_note = ${(params.customerNote || "").trim()},
          submitted_at = ${nowIso},
          submission_count = submission_count + 1,
          has_receipt = CASE WHEN ${Boolean(validatedReceipt)} THEN true ELSE has_receipt END,
          receipt_file_name = COALESCE(${validatedReceipt?.fileName ?? null}, receipt_file_name),
          receipt_mime_type = COALESCE(${validatedReceipt?.mimeType ?? null}, receipt_mime_type),
          receipt_size_bytes = COALESCE(${validatedReceipt?.sizeBytes ?? null}, receipt_size_bytes),
          receipt_sha256 = COALESCE(${validatedReceipt?.sha256 ?? null}, receipt_sha256),
          receipt_uploaded_at = COALESCE(${validatedReceipt ? nowIso : null}, receipt_uploaded_at),
          clarification_message = '',
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    if (validatedReceipt) {
      await tx`
        INSERT INTO public.bank_transfer_receipts (
          payment_id, file_name, mime_type, size_bytes, sha256, content_base64, uploaded_at
        ) VALUES (
          ${params.paymentId}, ${validatedReceipt.fileName}, ${validatedReceipt.mimeType},
          ${validatedReceipt.sizeBytes}, ${validatedReceipt.sha256}, ${validatedReceipt.contentBase64},
          ${nowIso}
        )
        ON CONFLICT (payment_id) DO UPDATE SET
          file_name = EXCLUDED.file_name,
          mime_type = EXCLUDED.mime_type,
          size_bytes = EXCLUDED.size_bytes,
          sha256 = EXCLUDED.sha256,
          content_base64 = EXCLUDED.content_base64,
          uploaded_at = EXCLUDED.uploaded_at
      `;
    }

    if (existing.printed_order_id) {
      await tx`
        UPDATE public.printed_orders
        SET payment_status = 'awaiting_verification',
            transfer_reference = ${params.transactionReference.trim()},
            updated_at = ${nowIso}
        WHERE id = ${Number(existing.printed_order_id)}
          AND payment_status <> 'paid'
      `;
    }

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'reader', ${params.userId}, ${String(existing.customer_email || "")},
        ${currentStatus === "awaiting_transfer" ? "submitted" : "resubmitted"},
        ${currentStatus}, ${nextStatus},
        ${`Submitted ref ${params.transactionReference.trim()} (${params.submittedAmountKobo} kobo)${duplicateReceiptWarning ? " [DUPLICATE_RECEIPT_HASH]" : ""}`},
        ${nowIso}
      )
    `;

    const [account] = await tx`
      SELECT * FROM public.bank_accounts WHERE id = ${Number(updated.bank_account_id)} LIMIT 1
    `;
    return {
      payment: formatBankTransferPayment(updated, account),
      duplicateReceiptWarning,
      message:
        nextStatus === "partial_payment"
          ? "Your transfer details were received, but the amount is less than the required total. Access cannot be activated until the full balance is verified."
          : nextStatus === "overpayment_review"
            ? "Your transfer details were received and flagged for overpayment review by our finance team. Verification is not instant."
            : "Transfer details submitted. Bank transfer verification is completed manually once funds reflect in our account.",
    };
  });
}

/**
 * Atomic, idempotent, concurrency-safe administrator verification & automatic access activation.
 * Requires MFA-authenticated admin confirmation that funds were actually received.
 */
export async function verifyAndActivateBankTransfer(
  sql: SqlClient,
  config: EdgeEnvConfig,
  params: {
    paymentId: number;
    admin: PublicAdmin;
    fundsReceivedConfirmed: boolean;
    verifiedAmountKobo?: number;
    adminNotes?: string;
    statementLineId?: number;
  },
) {
  if (!params.fundsReceivedConfirmed) {
    throw new HttpError(
      400,
      "Administrator must explicitly confirm that funds were received in the bank account.",
    );
  }

  const nowIso = new Date().toISOString();
  const dateCompact = nowIso.slice(0, 10).replace(/-/g, "");

  const settled = await sql.begin(async (tx) => {
    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${params.paymentId} FOR UPDATE
    `;
    if (!payment) throw new HttpError(404, "Bank transfer payment not found.");

    const currentStatus = String(payment.status);
    // Idempotent replay protection
    if (currentStatus === "access_activated" || currentStatus === "verified") {
      return {
        replayed: true,
        payment,
        entitlement: null,
        isRenewal: false,
      };
    }

    if (["refunded", "cancelled"].includes(currentStatus)) {
      throw new HttpError(409, `Cannot approve a payment with status '${currentStatus}'.`);
    }

    const expectedAmount = Number(payment.expected_amount_kobo);
    const verifiedAmount =
      params.verifiedAmountKobo !== undefined
        ? params.verifiedAmountKobo
        : Number(payment.submitted_amount_kobo ?? expectedAmount);

    if (verifiedAmount < expectedAmount) {
      throw new HttpError(
        400,
        "Verified amount is less than the expected payable amount. Partial payments cannot activate access.",
      );
    }

    // If confirming via statement line, lock and verify 1-to-1 allocation
    if (params.statementLineId) {
      const [line] = await tx`
        SELECT * FROM public.bank_statement_lines WHERE id = ${params.statementLineId} FOR UPDATE
      `;
      if (!line) throw new HttpError(404, "Bank statement line not found.");
      if (line.allocated_payment_id && Number(line.allocated_payment_id) !== params.paymentId) {
        throw new HttpError(
          409,
          "This bank statement transaction is already allocated to another purchase.",
        );
      }
      if (Number(line.amount_kobo) < expectedAmount) {
        throw new HttpError(
          400,
          "Bank statement credit amount is less than the expected payable amount.",
        );
      }
      if (String(line.currency) !== String(payment.currency)) {
        throw new HttpError(400, "Bank statement currency does not match payment currency.");
      }
      await tx`
        UPDATE public.bank_statement_lines
        SET allocated_payment_id = ${params.paymentId},
            allocated_by_admin_id = ${params.admin.id},
            allocated_at = ${nowIso}
        WHERE id = ${params.statementLineId}
      `;
    }

    const normalizedTxRef = String(payment.normalized_tx_ref || "");
    if (normalizedTxRef) {
      const dup = await tx`
        SELECT id FROM public.bank_transfer_payments
        WHERE normalized_tx_ref = ${normalizedTxRef}
          AND status IN ('verified', 'access_activated')
          AND id <> ${params.paymentId}
        LIMIT 1
      `;
      if (dup.length > 0) {
        throw new HttpError(
          409,
          "Duplicate transaction reference: this bank transfer has already been verified for another purchase.",
        );
      }
    }

    const receiptNumber =
      payment.receipt_number ||
      `BLR-${dateCompact}-${String(params.paymentId).padStart(6, "0")}`;

    let entitlement: Record<string, unknown> | null = null;
    let isRenewal = false;
    const orderKind = String(payment.order_kind) as BankTransferOrderKind;

    if (orderKind === "digital_edition" && payment.user_id) {
      const userId = Number(payment.user_id);
      const purchaseId = payment.digital_purchase_id ? Number(payment.digital_purchase_id) : null;
      const durationMonths = 12;

      const existingEnts = await tx`
        SELECT * FROM public.digital_entitlements
        WHERE user_id = ${userId} AND status <> 'revoked'
        ORDER BY id DESC LIMIT 1
        FOR UPDATE
      `;
      const currentEnt = existingEnts[0];
      isRenewal = Boolean(currentEnt && String(currentEnt.expires_at) > nowIso);

      let startsAt: string;
      let expiresAt: string;
      if (isRenewal && currentEnt) {
        startsAt = String(currentEnt.starts_at);
        expiresAt = addCalendarMonths(
          new Date(String(currentEnt.expires_at)),
          durationMonths,
        ).toISOString();
        const [ent] = await tx`
          UPDATE public.digital_entitlements
          SET expires_at = ${expiresAt},
              purchase_id = COALESCE(${purchaseId}, purchase_id),
              status = 'active',
              renewal_count = renewal_count + 1,
              updated_at = ${nowIso}
          WHERE id = ${Number(currentEnt.id)}
          RETURNING *
        `;
        entitlement = (ent as Record<string, unknown>) || null;
      } else {
        const win = computeEntitlementWindow(new Date(nowIso), durationMonths);
        startsAt = win.startsAt;
        expiresAt = win.expiresAt;
        const [ent] = await tx`
          INSERT INTO public.digital_entitlements (
            user_id, purchase_id, edition_year, access_type, access_scope, status,
            starts_at, expires_at, duration_months, renewal_count,
            legacy_persistent, legacy_review_required,
            granted_by_admin_id, grant_reason, granted_at, updated_at
          ) VALUES (
            ${userId}, ${purchaseId}, 2027, 'paid', 'edition_2027', 'active',
            ${startsAt}, ${expiresAt}, ${durationMonths}, 0,
            false, false, ${params.admin.id},
            ${params.adminNotes || `Verified bank transfer ${receiptNumber}`},
            ${nowIso}, ${nowIso}
          )
          ON CONFLICT (user_id, edition_year) DO UPDATE SET
            purchase_id = EXCLUDED.purchase_id,
            access_type = 'paid',
            status = 'active',
            starts_at = EXCLUDED.starts_at,
            expires_at = EXCLUDED.expires_at,
            duration_months = EXCLUDED.duration_months,
            granted_by_admin_id = EXCLUDED.granted_by_admin_id,
            grant_reason = EXCLUDED.grant_reason,
            granted_at = EXCLUDED.granted_at,
            revoked_at = NULL,
            revoke_reason = '',
            updated_at = EXCLUDED.updated_at
          RETURNING *
        `;
        entitlement = (ent as Record<string, unknown>) || null;
      }

      if (purchaseId) {
        await tx`
          UPDATE public.digital_purchases
          SET status = 'succeeded',
              transfer_reference = ${String(payment.transaction_reference || "")},
              verified_by_admin_id = ${params.admin.id},
              verified_at = ${nowIso},
              period_start_at = ${startsAt},
              period_end_at = ${expiresAt},
              admin_notes = ${params.adminNotes || ""},
              updated_at = ${nowIso}
          WHERE id = ${purchaseId}
        `;
      }
    } else if (orderKind === "printed_order" && payment.printed_order_id) {
      const orderId = Number(payment.printed_order_id);
      await tx`
        UPDATE public.printed_orders
        SET payment_status = 'paid',
            fulfillment_status = CASE
              WHEN fulfillment_status IN ('new', 'awaiting_delivery_quotation', 'awaiting_payment')
              THEN 'processing'
              ELSE fulfillment_status
            END,
            verified_by_admin_id = ${params.admin.id},
            paid_at = COALESCE(paid_at, ${nowIso}),
            updated_at = ${nowIso}
        WHERE id = ${orderId}
      `;
      await tx`SELECT public.deduct_printed_book_stock_if_available(${orderId})`;
    } else if (orderKind === "bulk_order" && payment.bulk_order_id) {
      const bulkId = Number(payment.bulk_order_id);
      await tx`
        UPDATE public.bulk_orders
        SET status = 'approved',
            fulfillment_status = CASE WHEN fulfillment_status = 'pending' THEN 'processing' ELSE fulfillment_status END,
            updated_at = ${nowIso}
        WHERE id = ${bulkId}
      `;
    }

    const [updatedPayment] = await tx`
      UPDATE public.bank_transfer_payments
      SET status = 'access_activated',
          verified_amount_kobo = ${verifiedAmount},
          funds_received_confirmed = true,
          verified_by_admin_id = ${params.admin.id},
          verified_at = ${nowIso},
          activated_at = ${nowIso},
          receipt_number = ${receiptNumber},
          admin_notes = ${params.adminNotes || String(payment.admin_notes || "")},
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'admin', ${params.admin.id}, ${params.admin.email},
        'verified', ${currentStatus}, 'access_activated',
        ${`Verified funds received (${verifiedAmount} kobo), receipt ${receiptNumber}${params.statementLineId ? ` via statement line #${params.statementLineId}` : ""}`},
        ${nowIso}
      )
    `;

    // In-app notification + eligible push event
    if (updatedPayment.user_id) {
      const notifTitle =
        orderKind === "digital_edition"
          ? isRenewal
            ? "Online reading access renewed"
            : "2027 Online reading access activated"
          : "Bank transfer payment verified";
      const notifBody =
        orderKind === "digital_edition"
          ? `Your bank transfer (${receiptNumber}) has been verified and your 12-month devotional access is now active.`
          : `Your bank transfer (${receiptNumber}) has been verified and your order is moving into fulfillment.`;
      await tx`
        INSERT INTO public.notification_events (
          user_id, category, title, body, action_url, dedupe_key, push_status, created_at
        ) VALUES (
          ${Number(updatedPayment.user_id)},
          ${orderKind === "digital_edition" ? "digital_purchase" : "printed_order"},
          ${notifTitle},
          ${notifBody},
          ${orderKind === "digital_edition" ? "/dashboard" : "/subscription"},
          ${`btp-verified:${params.paymentId}`},
          'pending',
          ${nowIso}
        )
        ON CONFLICT (dedupe_key) DO NOTHING
      `;
    }

    return {
      replayed: false,
      payment: updatedPayment,
      entitlement,
      isRenewal,
    };
  });

  // Queue transactional email confirmation outside transaction (Resend stays disabled unless explicitly enabled)
  if (!settled.replayed && settled.payment.customer_email) {
    const orderKind = String(settled.payment.order_kind) as BankTransferOrderKind;
    const fmtAmount = `₦${Math.round(Number(settled.payment.verified_amount_kobo || settled.payment.expected_amount_kobo) / 100).toLocaleString("en-NG")}`;
    if (orderKind === "digital_edition") {
      const templateKey = settled.isRenewal ? "online_access_renewed" : "online_access_confirmed";
      const rendered = renderEmailTemplate(
        templateKey,
        {
          name: String(settled.payment.customer_name || "Reader"),
          expiresAt: String(settled.entitlement?.expires_at || "").slice(0, 10),
          reference: String(settled.payment.receipt_number || settled.payment.payment_reference),
          amount: fmtAmount,
        },
        config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: settled.payment.user_id ? Number(settled.payment.user_id) : null,
        recipientEmail: String(settled.payment.customer_email),
        recipientName: String(settled.payment.customer_name || ""),
        templateKey,
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `btp-email:${params.paymentId}:${templateKey}`,
      });
    } else if (orderKind === "printed_order") {
      const rendered = renderEmailTemplate(
        "printed_payment_confirmed",
        {
          name: String(settled.payment.customer_name || "Reader"),
          orderNumber: String(settled.payment.receipt_number || settled.payment.payment_reference),
          amount: fmtAmount,
          paymentMethod: "Direct Bank Transfer",
        },
        config.appOrigin,
      );
      await enqueueEmail(sql, {
        userId: settled.payment.user_id ? Number(settled.payment.user_id) : null,
        recipientEmail: String(settled.payment.customer_email),
        recipientName: String(settled.payment.customer_name || ""),
        templateKey: "printed_payment_confirmed",
        channelKind: "transactional",
        subject: rendered.subject,
        htmlBody: rendered.html,
        textBody: rendered.text,
        idempotencyKey: `btp-email:${params.paymentId}:printed_payment_confirmed`,
      });
    }
  }

  return {
    replayed: settled.replayed,
    payment: formatBankTransferPayment(settled.payment),
    entitlement: settled.entitlement,
  };
}

/**
 * Controlled non-approval admin actions: under_verification, request_clarification, reject, refund.
 * Refunding a digital purchase atomically revokes the linked digital_entitlements row.
 */
export async function reviewBankTransferAction(
  sql: SqlClient,
  params: {
    paymentId: number;
    admin: PublicAdmin;
    action: "under_verification" | "request_clarification" | "reject" | "refund";
    message?: string;
    adminNotes?: string;
  },
) {
  const nowIso = new Date().toISOString();
  return await sql.begin(async (tx) => {
    const [payment] = await tx`
      SELECT * FROM public.bank_transfer_payments WHERE id = ${params.paymentId} FOR UPDATE
    `;
    if (!payment) throw new HttpError(404, "Bank transfer payment not found.");
    const currentStatus = String(payment.status);

    let nextStatus: BankTransferStatus;
    if (params.action === "under_verification") {
      if (["verified", "access_activated", "refunded"].includes(currentStatus)) {
        throw new HttpError(409, "Cannot move a finalized payment back to under_verification.");
      }
      nextStatus = "under_verification";
    } else if (params.action === "request_clarification") {
      if (["verified", "access_activated", "refunded"].includes(currentStatus)) {
        throw new HttpError(409, "Cannot request clarification on a finalized payment.");
      }
      nextStatus = "clarification_requested";
    } else if (params.action === "reject") {
      if (["verified", "access_activated", "refunded"].includes(currentStatus)) {
        throw new HttpError(409, "Use refund instead of reject for a verified payment.");
      }
      nextStatus = "rejected";
    } else {
      if (!["verified", "access_activated", "overpayment_review", "partial_payment"].includes(currentStatus)) {
        throw new HttpError(409, "Only verified or received-funds payments can be refunded.");
      }
      nextStatus = "refunded";
    }

    const [updated] = await tx`
      UPDATE public.bank_transfer_payments
      SET status = ${nextStatus},
          clarification_message = CASE WHEN ${params.action === "request_clarification"} THEN ${params.message || "Please re-check your transfer reference and upload a clearer receipt."} ELSE clarification_message END,
          rejection_reason = CASE WHEN ${params.action === "reject"} THEN ${params.message || "Transfer could not be confirmed in bank account."} ELSE rejection_reason END,
          refunded_at = CASE WHEN ${params.action === "refund"} THEN ${nowIso} ELSE refunded_at END,
          refund_reason = CASE WHEN ${params.action === "refund"} THEN ${params.message || "Administrator refund"} ELSE refund_reason END,
          admin_notes = COALESCE(${params.adminNotes ?? null}, admin_notes),
          updated_at = ${nowIso}
      WHERE id = ${params.paymentId}
      RETURNING *
    `;

    if (params.action === "refund") {
      if (payment.digital_purchase_id) {
        await tx`
          UPDATE public.digital_purchases
          SET status = 'refunded', updated_at = ${nowIso}
          WHERE id = ${Number(payment.digital_purchase_id)}
        `;
        await tx`
          UPDATE public.digital_entitlements
          SET status = 'revoked',
              revoked_at = ${nowIso},
              revoke_reason = ${params.message || "Bank transfer refunded"},
              updated_at = ${nowIso}
          WHERE purchase_id = ${Number(payment.digital_purchase_id)}
        `;
      }
      if (payment.printed_order_id) {
        await tx`
          UPDATE public.printed_orders
          SET payment_status = 'refunded', refunded_at = ${nowIso}, updated_at = ${nowIso}
          WHERE id = ${Number(payment.printed_order_id)}
        `;
      }
    }

    await tx`
      INSERT INTO public.bank_transfer_audit_events (
        payment_id, actor_type, actor_id, actor_label,
        event_type, from_status, to_status, detail, created_at
      ) VALUES (
        ${params.paymentId}, 'admin', ${params.admin.id}, ${params.admin.email},
        ${params.action}, ${currentStatus}, ${nextStatus},
        ${params.message || params.adminNotes || params.action},
        ${nowIso}
      )
    `;

    return { payment: formatBankTransferPayment(updated) };
  });
}

// --- CSV Bank Statement Parser & Reconciliation Matcher ---

export function parseCsvRows(csvText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const text = csvText.replace(/^\uFEFF/, "");

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell.trim());
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell.trim());
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    if (row.some((c) => c.length > 0)) rows.push(row);
  }
  return rows;
}

function parseAmountToKobo(raw: string): number {
  const cleaned = String(raw || "")
    .replace(/[₦$,\sNGNUSDGBP]/gi, "")
    .trim();
  if (!cleaned) return 0;
  const n = Number(cleaned);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

export async function importAndReconcileBankStatementCsv(
  sql: SqlClient,
  params: {
    admin: PublicAdmin;
    bankAccountId: number;
    fileName: string;
    csvText: string;
    dryRun?: boolean;
    columnMap: {
      dateColumn: string;
      creditColumn: string;
      referenceColumn?: string;
      narrationColumn?: string;
      senderColumn?: string;
    };
  },
) {
  const [account] = await sql`
    SELECT * FROM public.bank_accounts WHERE id = ${params.bankAccountId} LIMIT 1
  `;
  if (!account) throw new HttpError(404, "Bank account not found.");

  const rows = parseCsvRows(params.csvText);
  if (rows.length < 2) {
    throw new HttpError(400, "CSV statement must include a header row and at least one transaction row.");
  }

  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const colIdx = (name?: string) =>
    name ? headers.indexOf(name.trim().toLowerCase()) : -1;

  const dateIdx = colIdx(params.columnMap.dateColumn);
  const creditIdx = colIdx(params.columnMap.creditColumn);
  const refIdx = colIdx(params.columnMap.referenceColumn);
  const narrIdx = colIdx(params.columnMap.narrationColumn);
  const senderIdx = colIdx(params.columnMap.senderColumn);

  if (dateIdx < 0 || creditIdx < 0) {
    throw new HttpError(
      400,
      "Mapped dateColumn and creditColumn must match header names in the CSV file.",
    );
  }

  const fileSha256 = sha256Hex(params.csvText);
  const existingImport = await sql`
    SELECT id, file_name, created_at FROM public.bank_statement_imports
    WHERE file_sha256 = ${fileSha256}
    LIMIT 1
  `;
  if (existingImport.length > 0 && !params.dryRun) {
    throw new HttpError(
      409,
      `This bank statement file was already imported on ${String(existingImport[0].created_at)}.`,
    );
  }

  const pendingPayments = await sql`
    SELECT * FROM public.bank_transfer_payments
    WHERE currency = ${String(account.currency)}
      AND status IN ('awaiting_transfer', 'submitted', 'under_verification', 'clarification_requested', 'partial_payment', 'overpayment_review')
    ORDER BY id DESC
    LIMIT 500
  `;
  const verifiedRefsRows = await sql`
    SELECT normalized_tx_ref FROM public.bank_transfer_payments
    WHERE status IN ('verified', 'access_activated') AND normalized_tx_ref <> ''
  `;
  const verifiedRefSet = new Set(verifiedRefsRows.map((r) => String(r.normalized_tx_ref)));

  const existingFingerprintsRows = await sql`SELECT line_fingerprint FROM public.bank_statement_lines`;
  const existingFingerprints = new Set(
    existingFingerprintsRows.map((r) => String(r.line_fingerprint)),
  );

  const classifiedLines: Array<{
    txDate: string;
    amountKobo: number;
    currency: string;
    referenceToken: string;
    normalizedRef: string;
    senderHint: string;
    narrationSummary: string;
    lineFingerprint: string;
    classification: StatementMatchClassification;
    suggestedPaymentId: number | null;
    suggestedPaymentReference: string | null;
  }> = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const amountKobo = parseAmountToKobo(r[creditIdx] || "");
    if (amountKobo <= 0) continue; // Ignore debits/zero lines

    const txDate = (r[dateIdx] || "").slice(0, 32);
    const refRaw = refIdx >= 0 ? r[refIdx] || "" : "";
    const narrRaw = narrIdx >= 0 ? r[narrIdx] || "" : "";
    const senderRaw = senderIdx >= 0 ? r[senderIdx] || "" : "";

    // Extract BLT-... reference if embedded in narration
    const bltMatch = `${refRaw} ${narrRaw}`.toUpperCase().match(/BLT-[A-Z]{3}-\d{8}-[A-Z0-9]{4,}/);
    const referenceToken = (refRaw || bltMatch?.[0] || "").slice(0, 80);
    const normalizedRef = normalizeTxReference(referenceToken);
    const senderHint = senderRaw.slice(0, 80);
    // Keep only a minimal sanitized summary (avoid retaining full raw bank narrations/PII)
    const narrationSummary = narrRaw.replace(/\b\d{10,}\b/g, "[acct]").slice(0, 140);
    const lineFingerprint = sha256Hex(
      `${account.id}|${txDate}|${amountKobo}|${normalizedRef || narrationSummary}`,
    );

    let classification: StatementMatchClassification = "unmatched";
    let suggestedPaymentId: number | null = null;
    let suggestedPaymentReference: string | null = null;

    if (
      existingFingerprints.has(lineFingerprint) ||
      (normalizedRef && verifiedRefSet.has(normalizedRef))
    ) {
      classification = "duplicate_transaction";
    } else {
      const refCandidate = pendingPayments.find((p) => {
        const payRef = String(p.payment_reference || "").toUpperCase();
        const txRef = String(p.normalized_tx_ref || "");
        const haystack = `${refRaw} ${narrRaw}`.toUpperCase();
        return (
          (payRef && haystack.includes(payRef)) ||
          (txRef && normalizedRef && (txRef === normalizedRef || haystack.includes(txRef)))
        );
      });

      if (refCandidate) {
        suggestedPaymentId = Number(refCandidate.id);
        suggestedPaymentReference = String(refCandidate.payment_reference);
        classification =
          Number(refCandidate.expected_amount_kobo) === amountKobo
            ? "strong_match"
            : "amount_mismatch";
      } else {
        const amountCandidate = pendingPayments.find((p) => {
          if (Number(p.expected_amount_kobo) !== amountKobo) return false;
          const sName = String(p.sender_name || p.customer_name || "").toLowerCase();
          const tokens = sName.split(/\s+/).filter((t) => t.length >= 3);
          const hay = `${senderRaw} ${narrRaw}`.toLowerCase();
          return tokens.length === 0 || tokens.some((t) => hay.includes(t));
        });
        if (amountCandidate) {
          suggestedPaymentId = Number(amountCandidate.id);
          suggestedPaymentReference = String(amountCandidate.payment_reference);
          classification = "possible_match";
        }
      }
    }

    classifiedLines.push({
      txDate,
      amountKobo,
      currency: String(account.currency),
      referenceToken,
      normalizedRef,
      senderHint,
      narrationSummary,
      lineFingerprint,
      classification,
      suggestedPaymentId,
      suggestedPaymentReference,
    });
  }

  const matchedCount = classifiedLines.filter(
    (l) => l.classification === "strong_match" || l.classification === "possible_match",
  ).length;

  if (params.dryRun) {
    return {
      dryRun: true,
      duplicateFile: existingImport.length > 0,
      totalRows: rows.length - 1,
      creditRows: classifiedLines.length,
      matchedRows: matchedCount,
      lines: classifiedLines,
    };
  }

  const nowIso = new Date().toISOString();
  return await sql.begin(async (tx) => {
    const [imp] = await tx`
      INSERT INTO public.bank_statement_imports (
        bank_account_id, uploaded_by_admin_id, file_name, file_sha256,
        total_rows, credit_rows, matched_rows, created_at
      ) VALUES (
        ${params.bankAccountId}, ${params.admin.id}, ${params.fileName.slice(0, 140)},
        ${fileSha256}, ${rows.length - 1}, ${classifiedLines.length}, ${matchedCount}, ${nowIso}
      )
      RETURNING *
    `;

    const savedLines = [];
    for (const line of classifiedLines) {
      const inserted = await tx`
        INSERT INTO public.bank_statement_lines (
          import_id, tx_date, amount_kobo, currency, reference_token, normalized_ref,
          sender_hint, narration_summary, line_fingerprint, match_classification,
          suggested_payment_id, created_at
        ) VALUES (
          ${Number(imp.id)}, ${line.txDate}, ${line.amountKobo}, ${line.currency},
          ${line.referenceToken}, ${line.normalizedRef}, ${line.senderHint},
          ${line.narrationSummary}, ${line.lineFingerprint}, ${line.classification},
          ${line.suggestedPaymentId}, ${nowIso}
        )
        ON CONFLICT (line_fingerprint) DO NOTHING
        RETURNING *
      `;
      if (inserted[0]) savedLines.push(inserted[0]);
    }

    return {
      dryRun: false,
      importRecord: {
        id: Number(imp.id),
        fileName: String(imp.file_name),
        totalRows: Number(imp.total_rows),
        creditRows: Number(imp.credit_rows),
        matchedRows: Number(imp.matched_rows),
        createdAt: String(imp.created_at),
      },
      lines: savedLines,
    };
  });
}
