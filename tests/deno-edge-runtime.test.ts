import assert from "node:assert/strict";
import {
  buildOnlineAccessPaymentConfig,
  decodeBase64ToBytes,
  encodeBytesToBase64,
  formatCurrencyAmount,
  isBankAccountCompleteForCustomer,
  sha256Hex,
  submitBankTransferProof,
  utf8ByteLength,
  validateReceiptUpload,
} from "../supabase/functions/_shared/bankTransfers.ts";
import { hashPassword, verifyPassword } from "../supabase/functions/_shared/crypto.ts";
import { verifyResendWebhookRequest } from "../supabase/functions/_shared/email.ts";
import { registerBankTransferRoutes } from "../supabase/functions/_shared/routes/bankTransfers.ts";
import { registerReaderRoutes } from "../supabase/functions/_shared/routes/reader.ts";
import { EdgeRouter } from "../supabase/functions/_shared/http.ts";
import type { SqlClient } from "../supabase/functions/_shared/db.ts";

import fs from "node:fs";
import path from "node:path";

const denoRuntime = (
  globalThis as unknown as {
    Deno: {
      version: { deno: string };
      test: (name: string, fn: () => void | Promise<void>) => void;
    };
  }
).Deno;
const denoTest = denoRuntime.test;

function withNoGlobalBuffer<T>(fn: () => T): T {
  const g = globalThis as Record<string, unknown>;
  const prev = g.Buffer;
  g.Buffer = undefined;
  try {
    return fn();
  } finally {
    g.Buffer = prev;
  }
}

async function withNoGlobalBufferAsync<T>(fn: () => Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const prev = g.Buffer;
  g.Buffer = undefined;
  try {
    return await fn();
  } finally {
    g.Buffer = prev;
  }
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listTsFiles(full));
    else if (entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

denoTest("1. Runs in real Deno runtime and no Edge Function file uses global Buffer without explicit node:buffer import", () => {
  assert.ok(
    typeof denoRuntime?.version?.deno === "string" && denoRuntime.version.deno.length > 0,
    "Must execute under actual Deno runtime",
  );
  const edgeFiles = listTsFiles("supabase/functions");
  assert.ok(edgeFiles.length > 0, "Expected Supabase Edge Function TypeScript files");
  for (const file of edgeFiles) {
    const src = fs.readFileSync(file, "utf8");
    const usesBuffer = /\bBuffer\b/.test(src);
    if (usesBuffer) {
      assert.ok(
        /import\s+\{[^}]*\bBuffer\b[^}]*\}\s+from\s+["']node:buffer["']/.test(src),
        `${file} references Buffer without an explicit 'import { Buffer } from "node:buffer"'`,
      );
    }
  }
});

denoTest("2. PDF, PNG, and JPEG receipt validation, base64 round-trip, SHA-256, and quota byte length work with globalThis.Buffer = undefined", () => {
  withNoGlobalBuffer(() => {
    assert.equal(typeof (globalThis as Record<string, unknown>).Buffer, "undefined");

    // PDF receipt
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0x45, 0x4f, 0x46]);
    const pdfB64 = encodeBytesToBase64(pdfBytes);
    const pdfResult = validateReceiptUpload({
      fileName: "Access Bank Receipt #1.pdf",
      mimeType: "application/pdf",
      contentBase64: `data:application/pdf;base64,${pdfB64}`,
    });
    assert.equal(pdfResult.mimeType, "application/pdf");
    assert.equal(pdfResult.sizeBytes, pdfBytes.length);
    assert.equal(pdfResult.contentBase64, pdfB64);
    assert.equal(pdfResult.sha256, sha256Hex(pdfBytes));
    assert.equal(utf8ByteLength(pdfResult.contentBase64), pdfB64.length);
    assert.deepEqual(decodeBase64ToBytes(pdfResult.contentBase64), pdfBytes);

    // PNG receipt
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const pngB64 = encodeBytesToBase64(pngBytes);
    const pngResult = validateReceiptUpload({
      fileName: "receipt.png",
      mimeType: "image/png",
      contentBase64: pngB64,
    });
    assert.equal(pngResult.mimeType, "image/png");
    assert.equal(pngResult.sizeBytes, pngBytes.length);
    assert.equal(pngResult.sha256, sha256Hex(pngBytes));

    // JPEG receipt
    const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
    const jpgB64 = encodeBytesToBase64(jpgBytes);
    const jpgResult = validateReceiptUpload({
      fileName: "receipt.jpg",
      mimeType: "image/jpeg",
      contentBase64: jpgB64,
    });
    assert.equal(jpgResult.mimeType, "image/jpeg");
    assert.equal(jpgResult.sizeBytes, jpgBytes.length);
    assert.equal(jpgResult.sha256, sha256Hex(jpgBytes));

    // Spoofed magic bytes rejected with 400 (never 500)
    assert.throws(
      () =>
        validateReceiptUpload({
          fileName: "fake.pdf",
          mimeType: "application/pdf",
          contentBase64: encodeBytesToBase64(new TextEncoder().encode("<html>not a pdf</html>")),
        }),
      /do not match the declared PNG, JPEG, or PDF format/,
    );

    // Invalid base64 rejected with 400 (never 500)
    assert.throws(
      () =>
        validateReceiptUpload({
          fileName: "broken.pdf",
          mimeType: "application/pdf",
          contentBase64: "%%%not-valid-base64%%%",
        }),
      /invalid base64/,
    );
  });
});

denoTest("3. submitBankTransferProof atomically persists transfer details and PDF receipt with globalThis.Buffer = undefined", async () => {
  await withNoGlobalBufferAsync(async () => {
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x31, 0x20, 0x30, 0x20, 0x6f, 0x62, 0x6a]);
    const pdfB64 = encodeBytesToBase64(pdfBytes);

    const executedQueries: string[] = [];
    let savedReceipt = false;
    let savedAudit = false;

    const mockTx = (strings: TemplateStringsArray, ..._values: unknown[]) => {
      const query = strings.join(" ").replace(/\s+/g, " ").trim();
      executedQueries.push(query);

      if (query.includes("FROM public.bank_transfer_rate_events")) {
        return Promise.resolve([{ c: 0 }]);
      }
      if (query.includes("INSERT INTO public.bank_transfer_rate_events")) {
        return Promise.resolve([]);
      }
      if (query.includes("SELECT * FROM public.bank_transfer_payments WHERE id =")) {
        return Promise.resolve([
          {
            id: 3,
            payment_reference: "BLT-DIG-20261208-93B6B6",
            order_kind: "digital_edition",
            user_id: 160,
            digital_purchase_id: 3,
            printed_order_id: null,
            bulk_order_id: null,
            bank_account_id: 1,
            customer_name: "Controlled Payment Tester",
            customer_email: "payment-test@cossyteens.com",
            expected_amount_kobo: 350000,
            currency: "NGN",
            submitted_amount_kobo: null,
            verified_amount_kobo: null,
            status: "awaiting_transfer",
            sender_name: "",
            sender_bank: "",
            transaction_reference: "",
            normalized_tx_ref: "",
            transfer_date: null,
            customer_note: "",
            submitted_at: null,
            submission_count: 0,
            has_receipt: false,
            receipt_file_name: "",
            receipt_mime_type: "",
            receipt_size_bytes: 0,
            receipt_sha256: "",
            receipt_uploaded_at: null,
            receipt_pruned_at: null,
            funds_received_confirmed: false,
            verified_by_admin_id: null,
            verified_at: null,
            activated_at: null,
            receipt_number: null,
            overpayment_handling_note: "",
            admin_notes: "",
            clarification_message: "",
            rejection_reason: "",
            refunded_at: null,
            refund_reason: "",
            refund_transfer_confirmed: false,
            refund_reference: "",
            created_at: "2026-12-08T05:31:39.320Z",
            updated_at: "2026-12-08T05:31:39.320Z",
          },
        ]);
      }
      if (query.includes("FROM public.bank_transaction_allocations")) {
        return Promise.resolve([]);
      }
      if (query.includes("pg_advisory_xact_lock")) {
        return Promise.resolve([]);
      }
      if (query.includes("FROM public.bank_transfer_receipts")) {
        return Promise.resolve([{ total_encoded_bytes: 0 }]);
      }
      if (query.includes("WHERE receipt_sha256 =")) {
        return Promise.resolve([]);
      }
      if (query.includes("UPDATE public.bank_transfer_payments")) {
        return Promise.resolve([
          {
            id: 3,
            payment_reference: "BLT-DIG-20261208-93B6B6",
            order_kind: "digital_edition",
            user_id: 160,
            digital_purchase_id: 3,
            printed_order_id: null,
            bulk_order_id: null,
            bank_account_id: 1,
            customer_name: "Controlled Payment Tester",
            customer_email: "payment-test@cossyteens.com",
            expected_amount_kobo: 350000,
            currency: "NGN",
            submitted_amount_kobo: 350000,
            verified_amount_kobo: null,
            status: "submitted",
            sender_name: "Controlled Payment Tester",
            sender_bank: "Access Bank",
            transaction_reference: "NIP-DENO-20261208-001",
            normalized_tx_ref: "NIPDENO20261208001",
            transfer_date: "2026-12-08T06:00",
            customer_note: "Actual bank transfer",
            submitted_at: "2026-12-08T06:30:00.000Z",
            submission_count: 1,
            has_receipt: true,
            receipt_file_name: "transfer-receipt.pdf",
            receipt_mime_type: "application/pdf",
            receipt_size_bytes: pdfBytes.length,
            receipt_sha256: sha256Hex(pdfBytes),
            receipt_uploaded_at: "2026-12-08T06:30:00.000Z",
            receipt_pruned_at: null,
            funds_received_confirmed: false,
            verified_by_admin_id: null,
            verified_at: null,
            activated_at: null,
            receipt_number: null,
            overpayment_handling_note: "",
            admin_notes: "",
            clarification_message: "",
            rejection_reason: "",
            refunded_at: null,
            refund_reason: "",
            refund_transfer_confirmed: false,
            refund_reference: "",
            created_at: "2026-12-08T05:31:39.320Z",
            updated_at: "2026-12-08T06:30:00.000Z",
          },
        ]);
      }
      if (query.includes("INSERT INTO public.bank_transfer_receipts")) {
        savedReceipt = true;
        return Promise.resolve([]);
      }
      if (query.includes("UPDATE public.digital_purchases")) {
        return Promise.resolve([]);
      }
      if (query.includes("INSERT INTO public.bank_transfer_audit_events")) {
        savedAudit = true;
        return Promise.resolve([]);
      }
      if (query.includes("SELECT * FROM public.bank_accounts")) {
        return Promise.resolve([
          {
            id: 1,
            bank_name: "Access Bank",
            account_name: "Cossy Teens Consult Enterprises",
            account_number: "0000000000",
            currency: "NGN",
            is_default: true,
            enabled: true,
            instructions: "",
            updated_at: "2026-12-08T05:31:39.320Z",
          },
        ]);
      }
      return Promise.resolve([]);
    };

    const mockSql = Object.assign(mockTx, {
      begin: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => await fn(mockTx),
    }) as unknown as SqlClient;

    const result = await submitBankTransferProof(mockSql, {
      paymentId: 3,
      userId: 160,
      ip: "127.0.0.1",
      senderName: "Controlled Payment Tester",
      senderBank: "Access Bank",
      submittedAmountKobo: 350000,
      transactionReference: "NIP-DENO-20261208-001",
      transferDate: "2026-12-08T06:00",
      customerNote: "Actual bank transfer",
      receipt: {
        fileName: "transfer-receipt.pdf",
        mimeType: "application/pdf",
        contentBase64: pdfB64,
      },
    });

    assert.equal(result.payment.status, "submitted");
    assert.equal(result.payment.hasReceipt, true);
    assert.equal(result.payment.transactionReference, "NIP-DENO-20261208-001");
    assert.equal(savedReceipt, true, "Receipt must be persisted in public.bank_transfer_receipts");
    assert.equal(savedAudit, true, "Audit event must be persisted in public.bank_transfer_audit_events");
  });
});

denoTest("4. Edge routes, crypto, and Resend Svix webhook modules load and execute cleanly in Deno", async () => {
  const router = new EdgeRouter();
  const noopSql = (() => Promise.resolve([])) as unknown as SqlClient;
  registerBankTransferRoutes(router, noopSql);
  registerReaderRoutes(router, noopSql);

  const hash = await hashPassword("BalancedLifeDenoTest123!");
  assert.equal(await verifyPassword("BalancedLifeDenoTest123!", hash), true);
  assert.equal(await verifyPassword("WrongPassword!", hash), false);

  const validShared = verifyResendWebhookRequest({
    secret: "whsec_test_secret",
    rawBody: "{}",
    svixId: "",
    svixTimestamp: "",
    svixSignature: "",
    sharedSecretHeader: "whsec_test_secret",
  });
  assert.equal(validShared, true);
});

denoTest("5. Simplified Online Access payment config distinguishes domiciliary vs domestic accounts and returns all 3 countries cleanly in Deno", () => {
  withNoGlobalBuffer(() => {
    assert.equal(formatCurrencyAmount(350000, "NGN"), "₦3,500");
    assert.equal(formatCurrencyAmount(500, "USD"), "$5.00");
    assert.equal(formatCurrencyAmount(400, "GBP"), "£4.00");

    // Foreign-currency domiciliary accounts do NOT require US ABA routing or UK sort code
    const usDomiciliaryCheck = isBankAccountCompleteForCustomer(
      {
        country: "US",
        currency: "USD",
        accountRail: "domiciliary",
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult",
        accountNumber: "2002256283",
        routingNumber: "",
      },
      500,
    );
    assert.equal(usDomiciliaryCheck.complete, true);

    const gbDomiciliaryCheck = isBankAccountCompleteForCustomer(
      {
        country: "GB",
        currency: "GBP",
        accountRail: "domiciliary",
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult",
        accountNumber: "2002391667",
        sortCode: "",
      },
      400,
    );
    assert.equal(gbDomiciliaryCheck.complete, true);

    // Domestic US & UK accounts DO require ABA routing / UK sort code
    const usDomesticCheck = isBankAccountCompleteForCustomer(
      {
        country: "US",
        currency: "USD",
        accountRail: "us_domestic",
        bankName: "Mercury Bank",
        accountName: "Cossy Teens",
        accountNumber: "12345678",
        routingNumber: "",
      },
      500,
    );
    assert.equal(usDomesticCheck.complete, false);
    assert.ok(usDomesticCheck.missingFields.includes("US routing number (ABA)"));

    const gbDomesticCheck = isBankAccountCompleteForCustomer(
      {
        country: "GB",
        currency: "GBP",
        accountRail: "uk_domestic",
        bankName: "Barclays UK",
        accountName: "Cossy Teens",
        accountNumber: "12345678",
        sortCode: "04-00-75",
      },
      400,
    );
    assert.equal(gbDomesticCheck.complete, true);

    const cfg = buildOnlineAccessPaymentConfig(
      {
        digitalEditionPriceKobo: 350000,
        digitalPriceUsdCents: 500,
        digitalPriceGbpPence: 400,
        digitalEditionAvailability: "available",
        digitalAccessDurationMonths: 12,
        bankTransferEnabled: true,
        whatsappSupportNumber: "+2349055002143",
        whatsappSupportDisplay: "0905 500 2143",
      } as Parameters<typeof buildOnlineAccessPaymentConfig>[0],
      [
        {
          id: 1,
          country: "NG",
          account_rail: "ng_local",
          currency: "NGN",
          bank_name: "Access Bank",
          account_name: "Cossy Teens Consult Enterprises",
          account_number: "1996043204",
          enabled: true,
          is_default: true,
        },
        {
          id: 2,
          country: "US",
          account_rail: "domiciliary",
          currency: "USD",
          bank_name: "Access Bank",
          account_name: "Cossy Teens Consult",
          account_number: "2002256283",
          routing_number: "",
          enabled: true,
          is_default: true,
        },
        {
          id: 3,
          country: "GB",
          account_rail: "domiciliary",
          currency: "GBP",
          bank_name: "Access Bank",
          account_name: "Cossy Teens Consult",
          account_number: "2002391667",
          sort_code: "",
          enabled: false,
          is_default: true,
        },
      ],
    );
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.defaultCountry, "NG");
    assert.deepEqual(cfg.countries.map((c) => c.country), ["NG", "US", "GB"]);
    assert.equal(cfg.countries[0].available, true);
    assert.equal(cfg.countries[1].available, true);
    assert.equal(cfg.countries[1].formattedPrice, "$5.00");
    assert.equal(cfg.countries[2].available, false);
    assert.equal(cfg.countries[2].bankAccount, null);
  });
});
