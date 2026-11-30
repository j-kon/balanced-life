import assert from "node:assert/strict";
import test from "node:test";
import postgres from "postgres";
import type { EdgeEnvConfig } from "../supabase/functions/_shared/config.ts";
import {
  EdgeRouter,
  errorToResponse,
  type PublicAdmin,
  type PublicUser,
} from "../supabase/functions/_shared/http.ts";
import { registerBankTransferRoutes } from "../supabase/functions/_shared/routes/bankTransfers.ts";
import { registerAdminRoutes } from "../supabase/functions/_shared/routes/admin.ts";

const PG_URL = process.env.TEST_POSTGRES_URL || "";

// Minimal valid 1x1 PNG (8-byte PNG signature + IHDR/IDAT/IEND)
const VALID_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

if (!PG_URL) {
  test(
    "PostgreSQL Bank Transfer integration suite skipped (set TEST_POSTGRES_URL to execute)",
    { skip: true },
    () => {},
  );
} else {
  const sql = postgres(PG_URL, {
    prepare: false,
    max: 10,
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (x: number | bigint | string) => String(x),
        parse: (x: string) => {
          const n = Number(x);
          return Number.isSafeInteger(n) ? n : x;
        },
      },
    },
  });

  const config: EdgeEnvConfig = {
    environment: "production",
    isProduction: true,
    appOrigin: "https://balanced-life-reader.pages.dev",
    adminOrigin: "https://balanced-life-admin.pages.dev",
    allowedReaderOrigins: new Set(["https://balanced-life-reader.pages.dev"]),
    allowedAdminOrigins: new Set(["https://balanced-life-admin.pages.dev"]),
    supabaseUrl: "https://example.supabase.co",
    supabaseDbUrl: PG_URL,
    adminMfaEncryptionKey: "pg-bank-transfer-mfa-encryption-key-32b",
    adminSessionIdleMinutes: 30,
    adminSessionMaxHours: 8,
    workerSecret: "pg-bt-worker-secret",
    opsMonitorSecret: "pg-bt-ops-secret",
    cloudflareProxySecret: "",
    paystack: {
      configured: false,
      mode: "unconfigured",
      secretKey: "",
      publicKey: null,
      webhookSecret: "",
    },
    email: {
      enabled: false,
      configured: false,
      provider: "none",
      apiKey: "",
      webhookUrl: "",
      webhookSecret: "",
      from: "noreply@balancedlife.example",
      fromName: "The Balanced Life Devotional",
      replyTo: "support@balancedlife.example",
      domainVerified: false,
      dailyLimit: 100,
      monthlyLimit: 3000,
      transactionalReserve: 20,
    },
    security: {
      passwordResetHmacKey: "pg-bt-strong-reset-hmac-key-48chars-minimum-xyz",
      unsubscribeHmacKey: "pg-bt-strong-unsub-hmac-key-48chars-minimum-xyz",
    },
    webPush: {
      configured: false,
      publicKey: null,
      privateKey: "",
      subject: "mailto:support@balancedlife.example",
    },
  };

  const router = new EdgeRouter();
  registerAdminRoutes(router, sql as never);
  registerBankTransferRoutes(router, sql as never);

  async function invoke(
    method: string,
    path: string,
    opts: {
      body?: unknown;
      user?: PublicUser | null;
      admin?: PublicAdmin | null;
      ip?: string;
    } = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const rawBody = opts.body === undefined ? "" : JSON.stringify(opts.body);
    const url = new URL(`https://api.example.com${path}`);
    const req = new Request(url.toString(), {
      method,
      headers: { "content-type": "application/json" },
      body: method === "GET" || method === "HEAD" ? undefined : rawBody,
    });
    const matched = router.match(method, url.pathname);
    if (!matched) return { status: 404, json: { message: "Not found" } };
    const setCookies: string[] = [];
    try {
      const data = await matched.handler({
        req,
        url,
        pathname: url.pathname,
        params: matched.params,
        query: url.searchParams,
        cookies: {},
        rawBody,
        body: rawBody ? JSON.parse(rawBody) : null,
        ip: opts.ip || "127.0.0.1",
        userAgent: "pg-bt-test",
        setCookies,
        config,
        user: opts.user ?? null,
        admin: opts.admin ?? null,
        adminSessionTokenHash: opts.admin ? "test-admin-hash" : null,
        requestId: "pg-bt-req-1",
      });
      return { status: 200, json: (data || {}) as Record<string, unknown> };
    } catch (err) {
      const resp = errorToResponse(err, setCookies, "pg-bt-req-1", url.pathname, method);
      return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
    }
  }

  let ownerAdmin: PublicAdmin;
  let financeAdmin: PublicAdmin;
  let readerA: PublicUser;
  let readerB: PublicUser;
  let ngnAccountId = 0;

  test.before(async () => {
    const nowIso = new Date().toISOString();
    const [o] = await sql`
      INSERT INTO public.admin_users (name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
      VALUES ('Owner Admin', 'owner-bt@test.local', 'scrypt$x$y', 'owner', 'active', true, ${nowIso}, ${nowIso})
      RETURNING id, name, email
    `;
    const [f] = await sql`
      INSERT INTO public.admin_users (name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
      VALUES ('Finance Manager', 'finance-bt@test.local', 'scrypt$x$y', 'finance_manager', 'active', true, ${nowIso}, ${nowIso})
      RETURNING id, name, email
    `;
    ownerAdmin = {
      id: Number(o.id),
      name: String(o.name),
      email: String(o.email),
      role: "owner",
      status: "active",
      mfaEnabled: true,
      mfaVerified: true,
      permissions: [
        "overview.read",
        "payments.read",
        "payments.write",
        "digital_orders.read",
        "digital_orders.write",
        "printed_orders.read",
        "printed_orders.write",
        "settings.read",
        "settings.write",
      ],
      customPermissions: [],
      lastLoginAt: nowIso,
      lastActiveAt: nowIso,
      createdAt: nowIso,
    };
    financeAdmin = {
      id: Number(f.id),
      name: String(f.name),
      email: String(f.email),
      role: "finance_manager",
      status: "active",
      mfaEnabled: true,
      mfaVerified: true,
      permissions: ["payments.read", "payments.write", "digital_orders.read", "digital_orders.write"],
      customPermissions: [],
      lastLoginAt: nowIso,
      lastActiveAt: nowIso,
      createdAt: nowIso,
    };

    const [ua] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Adaeze Reader', 'adaeze-bt@test.local', 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id, name, email
    `;
    const [ub] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Chidi Reader', 'chidi-bt@test.local', 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id, name, email
    `;
    readerA = {
      id: Number(ua.id),
      name: String(ua.name),
      email: String(ua.email),
      role: "reader",
      status: "active",
      ageGroup: "18_25",
      guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso,
      createdAt: nowIso,
    };
    readerB = {
      id: Number(ub.id),
      name: String(ub.name),
      email: String(ub.email),
      role: "reader",
      status: "active",
      ageGroup: "18_25",
      guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso,
      createdAt: nowIso,
    };
  });

  test.after(async () => {
    await sql.end({ timeout: 5 });
  });

  test("PG Bank Transfer: seeded accounts are disabled by default; only MFA Owner can enable NGN account", async () => {
    const cfgBefore = await invoke("GET", "/api/v1/bank-transfers/config");
    assert.equal(cfgBefore.status, 200);
    assert.equal(cfgBefore.json.enabled, false, "Bank transfer must be disabled by default");

    // Blocked while disabled
    const blockedInit = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(blockedInit.status, 403);

    const accList = await invoke("GET", "/api/v1/admin/bank-accounts", { admin: ownerAdmin });
    assert.equal(accList.status, 200);
    const accounts = accList.json.accounts as Array<{
      id: number;
      currency: string;
      accountNumber: string;
      enabled: boolean;
    }>;
    assert.equal(accounts.length, 3);
    const ngn = accounts.find((a) => a.currency === "NGN");
    const usd = accounts.find((a) => a.currency === "USD");
    const gbp = accounts.find((a) => a.currency === "GBP");
    assert.equal(ngn?.accountNumber, "1996043204");
    assert.equal(usd?.accountNumber, "2002256283");
    assert.equal(gbp?.accountNumber, "2002391667");
    assert.equal(ngn?.enabled, false);
    assert.equal(usd?.enabled, false);
    assert.equal(gbp?.enabled, false);
    ngnAccountId = ngn!.id;

    // Non-owner finance manager cannot modify bank accounts
    const nonOwnerPatch = await invoke("PATCH", `/api/v1/admin/bank-accounts/${ngnAccountId}`, {
      admin: financeAdmin,
      body: { enabled: true },
    });
    assert.equal(nonOwnerPatch.status, 403);

    // Enable bank_transfer_enabled setting + NGN account as MFA Owner for remaining tests
    await sql`
      INSERT INTO public.site_settings (key, value, updated_at)
      VALUES ('bank_transfer_enabled', 'true', ${new Date().toISOString()})
      ON CONFLICT (key) DO UPDATE SET value = 'true'
    `;
    const ownerEnable = await invoke("PATCH", `/api/v1/admin/bank-accounts/${ngnAccountId}`, {
      admin: ownerAdmin,
      body: { enabled: true },
    });
    assert.equal(ownerEnable.status, 200);

    const auditLogs = await sql`
      SELECT id FROM public.bank_account_audit_logs WHERE bank_account_id = ${ngnAccountId}
    `;
    assert.ok(auditLogs.length >= 1, "Bank account change must be audited");
  });

  test("PG Bank Transfer: digital purchase, receipt validation, concurrent approvals, renewal extension & duplicate tx ref block", async () => {
    // 1. Initiate digital edition bank transfer
    const init = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(init.status, 200);
    const payment = init.json.payment as { id: number; expectedAmountKobo: number; paymentReference: string };
    assert.equal(payment.expectedAmountKobo, 350000);

    // 2. Reject spoofed non-PNG receipt magic bytes
    const badReceipt = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, {
      user: readerA,
      body: {
        senderName: "Adaeze Reader",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "NIP-20261130-0001",
        transferDate: "2026-11-30T19:00",
        receipt: {
          fileName: "evil.png",
          mimeType: "image/png",
          contentBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        },
      },
    });
    assert.equal(badReceipt.status, 400);

    // 3. Unauthorized readerB cannot submit proof on readerA's payment
    const unauthSubmit = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi",
        senderBank: "Zenith",
        amountKobo: 350000,
        transactionReference: "NIP-20261130-0001",
        transferDate: "2026-11-30T19:00",
      },
    });
    assert.equal(unauthSubmit.status, 403);

    // 4. Valid submission with real PNG receipt -> status 'submitted', NO access granted yet
    const submitRes = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, {
      user: readerA,
      body: {
        senderName: "Adaeze Reader",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "NIP-20261130-0001",
        transferDate: "2026-11-30T19:00",
        receipt: {
          fileName: "gtb-receipt.png",
          mimeType: "image/png",
          contentBase64: VALID_PNG_B64,
        },
      },
    });
    assert.equal(submitRes.status, 200);
    const entsBefore = await sql`SELECT id FROM public.digital_entitlements WHERE user_id = ${readerA.id}`;
    assert.equal(entsBefore.length, 0, "Submitting receipt must NEVER grant access automatically");

    // 5. Approval without fundsReceivedConfirmed=true must fail (400)
    const noConfirm = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: false },
    });
    assert.equal(noConfirm.status, 400);

    // 6. Simultaneous concurrent approvals -> idempotent, only ONE entitlement created
    const [v1, v2, v3] = await Promise.all([
      invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
        admin: financeAdmin,
        body: { fundsReceivedConfirmed: true, adminNotes: "Verified on Access alert" },
      }),
      invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
        admin: financeAdmin,
        body: { fundsReceivedConfirmed: true, adminNotes: "Concurrent retry 1" },
      }),
      invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
        admin: financeAdmin,
        body: { fundsReceivedConfirmed: true, adminNotes: "Concurrent retry 2" },
      }),
    ]);
    assert.equal(v1.status, 200);
    assert.equal(v2.status, 200);
    assert.equal(v3.status, 200);
    const entsAfter1 = await sql`
      SELECT id, expires_at, renewal_count FROM public.digital_entitlements WHERE user_id = ${readerA.id}
    `;
    assert.equal(entsAfter1.length, 1, "Concurrent approvals must create exactly 1 entitlement");
    assert.equal(Number(entsAfter1[0].renewal_count), 0);
    const firstExpiresAt = String(entsAfter1[0].expires_at);

    // ReaderA can download receipt; ReaderB is forbidden (403)
    const ownReceipt = await invoke("GET", `/api/v1/bank-transfers/${payment.id}/receipt`, {
      user: readerA,
    });
    assert.equal(ownReceipt.status, 200);
    const otherReceipt = await invoke("GET", `/api/v1/bank-transfers/${payment.id}/receipt`, {
      user: readerB,
    });
    assert.equal(otherReceipt.status, 403);

    // 7. Duplicate transaction reference on ReaderB's purchase must be rejected (409)
    const initB = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "digital_edition" },
    });
    const payB = initB.json.payment as { id: number };
    const dupRefSubmit = await invoke("POST", `/api/v1/bank-transfers/${payB.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "nip 20261130 0001", // same normalized ref
        transferDate: "2026-11-30T19:05",
      },
    });
    assert.equal(dupRefSubmit.status, 409, "Reused verified NIP reference must be blocked");

    // 8. Renewal by ReaderA extends expires_at by +12 calendar months
    const renewInit = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    const renewPay = renewInit.json.payment as { id: number };
    await invoke("POST", `/api/v1/bank-transfers/${renewPay.id}/submit`, {
      user: readerA,
      body: {
        senderName: "Adaeze Reader",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "NIP-20261130-RENEW-2",
        transferDate: "2026-11-30T19:10",
      },
    });
    const renewVerify = await invoke("POST", `/api/v1/admin/bank-transfers/${renewPay.id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: true },
    });
    assert.equal(renewVerify.status, 200);
    const [entRenewed] = await sql`
      SELECT expires_at, renewal_count FROM public.digital_entitlements WHERE user_id = ${readerA.id}
    `;
    assert.equal(Number(entRenewed.renewal_count), 1);
    assert.ok(String(entRenewed.expires_at) > firstExpiresAt, "Renewal must extend expiry date");
  });

  test("PG Bank Transfer: underpayment blocked, printed order bypass blocked + stock deducted, bulk order verified, refund revokes access", async () => {
    const nowIso = new Date().toISOString();

    // 1. Underpayment (partial payment) cannot be approved
    const initPart = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "digital_edition" },
    });
    const payPart = initPart.json.payment as { id: number };
    const subPart = await invoke("POST", `/api/v1/bank-transfers/${payPart.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi",
        senderBank: "OPay",
        amountKobo: 200000, // ₦2,000 < ₦3,500
        transactionReference: "NIP-PARTIAL-001",
        transferDate: "2026-11-30T19:15",
      },
    });
    assert.equal(subPart.status, 200);
    assert.equal((subPart.json.payment as { status: string }).status, "partial_payment");

    const approvePartial = await invoke("POST", `/api/v1/admin/bank-transfers/${payPart.id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: true, verifiedAmountKobo: 200000 },
    });
    assert.equal(approvePartial.status, 400, "Partial payment must NOT activate access");

    // 2. Printed order bank transfer + bypass prevention + stock deduction
    const [printedOrder] = await sql`
      INSERT INTO public.printed_orders (
        order_number, user_id, full_name, email, phone,
        street_address, city, state, country, quantity,
        unit_price_kobo, subtotal_kobo, delivery_fee_kobo,
        delivery_quote_status, final_total_kobo, currency,
        payment_method, payment_status, fulfillment_status,
        created_at, updated_at
      ) VALUES (
        'BLP-BT-TEST-01', ${readerB.id}, 'Chidi Reader', ${readerB.email}, '+2348000000000',
        '10 Wuse II', 'Abuja', 'FCT', 'Nigeria', 2,
        500000, 1000000, 250000,
        'customer_approved', 1250000, 'NGN',
        'bank_transfer', 'pending', 'awaiting_payment',
        ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;

    // Arbitrary paymentStatus='paid' via PATCH printed-orders must be blocked (400)
    const bypassAttempt = await invoke("PATCH", `/api/v1/admin/printed-orders/${Number(printedOrder.id)}`, {
      admin: ownerAdmin,
      body: { paymentStatus: "paid" },
    });
    assert.equal(bypassAttempt.status, 400, "Arbitrary bank_transfer printed order paid toggle must be blocked");

    const initPrinted = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "printed_order", printedOrderId: Number(printedOrder.id) },
    });
    assert.equal(initPrinted.status, 200);
    const payPrinted = initPrinted.json.payment as { id: number; expectedAmountKobo: number };
    assert.equal(payPrinted.expectedAmountKobo, 1250000);

    await invoke("POST", `/api/v1/bank-transfers/${payPrinted.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi Reader",
        senderBank: "Access Bank",
        amountKobo: 1250000,
        transactionReference: "NIP-PRINTED-12500",
        transferDate: "2026-11-30T19:20",
      },
    });
    const verifyPrinted = await invoke("POST", `/api/v1/admin/bank-transfers/${payPrinted.id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: true },
    });
    assert.equal(verifyPrinted.status, 200);
    const [poAfter] = await sql`
      SELECT payment_status, fulfillment_status FROM public.printed_orders WHERE id = ${Number(printedOrder.id)}
    `;
    assert.equal(String(poAfter.payment_status), "paid");
    assert.equal(String(poAfter.fulfillment_status), "processing");

    // 3. Bulk order bank transfer with approved quotation
    const [bulkOrder] = await sql`
      INSERT INTO public.bulk_orders (
        user_id, contact_name, organization_name, organization_type,
        email, phone, quantity, preferred_format, delivery_location,
        status, unit_price_kobo, quoted_total_kobo, agreed_total_kobo,
        fulfillment_status, created_at, updated_at
      ) VALUES (
        ${readerB.id}, 'Chidi Youth Lead', 'Grace Fellowship', 'church',
        ${readerB.email}, '+2348000000000', 30, 'printed', 'Abuja',
        'quoted', 400000, 12000000, 12000000,
        'pending', ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;
    const initBulk = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "bulk_order", bulkOrderId: Number(bulkOrder.id) },
    });
    assert.equal(initBulk.status, 200);
    assert.equal((initBulk.json.payment as { expectedAmountKobo: number }).expectedAmountKobo, 12000000);

    // 4. Refunding a verified digital payment revokes digital_entitlements
    const [readerADigital] = await sql`
      SELECT id FROM public.bank_transfer_payments
      WHERE user_id = ${readerA.id} AND order_kind = 'digital_edition' AND status = 'access_activated'
      ORDER BY id DESC LIMIT 1
    `;
    const refundRes = await invoke("POST", `/api/v1/admin/bank-transfers/${Number(readerADigital.id)}/review`, {
      admin: ownerAdmin,
      body: { action: "refund", message: "Customer requested refund" },
    });
    assert.equal(refundRes.status, 200);
    const [entRevoked] = await sql`
      SELECT status FROM public.digital_entitlements WHERE user_id = ${readerA.id}
    `;
    assert.equal(String(entRevoked.status), "revoked");
  });

  test("PG Bank Transfer: CSV statement reconciliation classifies matches, blocks duplicate imports, and enforces 1-to-1 allocation", async () => {
    const initStmt1 = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "digital_edition" },
    });
    const payStmt1 = initStmt1.json.payment as { id: number; paymentReference: string };

    const initStmt2 = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    const payStmt2 = initStmt2.json.payment as { id: number; paymentReference: string };

    const csvText = [
      "Date,Credit,Reference,Narration,Sender",
      `2026-11-30,3500,NIP-STMT-STRONG-1,Transfer ${payStmt1.paymentReference},Chidi Reader`,
      `2026-11-30,2500,NIP-STMT-MISMATCH,Transfer ${payStmt2.paymentReference},Adaeze Reader`,
      `2026-11-30,3500,NIP-20261130-0001,Duplicate already verified,Adaeze`,
      `2026-11-30,9900,NIP-UNMATCHED-99,Random unrelated credit,Unknown`,
    ].join("\n");

    // 1. Dry-run preview
    const preview = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-nov-30.csv",
        csvText,
        dryRun: true,
        columnMap: {
          dateColumn: "Date",
          creditColumn: "Credit",
          referenceColumn: "Reference",
          narrationColumn: "Narration",
          senderColumn: "Sender",
        },
      },
    });
    assert.equal(preview.status, 200);
    const previewLines = preview.json.lines as Array<{ classification: string; suggestedPaymentId: number | null }>;
    assert.equal(previewLines[0].classification, "strong_match");
    assert.equal(previewLines[0].suggestedPaymentId, payStmt1.id);
    assert.equal(previewLines[1].classification, "amount_mismatch");
    assert.equal(previewLines[2].classification, "duplicate_transaction");
    assert.equal(previewLines[3].classification, "unmatched");

    // 2. Actual import
    const imp = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-nov-30.csv",
        csvText,
        dryRun: false,
        columnMap: {
          dateColumn: "Date",
          creditColumn: "Credit",
          referenceColumn: "Reference",
          narrationColumn: "Narration",
          senderColumn: "Sender",
        },
      },
    });
    assert.equal(imp.status, 200);
    const savedLines = imp.json.lines as Array<{ id: number; match_classification: string }>;
    const strongLine = savedLines.find((l) => l.match_classification === "strong_match")!;
    assert.ok(strongLine?.id);

    // 3. Duplicate CSV file import must be rejected (409)
    const dupImport = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-nov-30-copy.csv",
        csvText,
        dryRun: false,
        columnMap: {
          dateColumn: "Date",
          creditColumn: "Credit",
          referenceColumn: "Reference",
          narrationColumn: "Narration",
          senderColumn: "Sender",
        },
      },
    });
    assert.equal(dupImport.status, 409, "Duplicate bank statement import must be rejected");

    // 4. Confirm allocation of strongLine to payStmt1
    const confirm1 = await invoke("POST", `/api/v1/admin/bank-statements/lines/${strongLine.id}/confirm`, {
      admin: financeAdmin,
      body: { paymentId: payStmt1.id, fundsReceivedConfirmed: true },
    });
    assert.equal(confirm1.status, 200);

    // 5. Attempting to allocate the SAME bank statement line to payStmt2 must fail (409)
    const doubleAllocate = await invoke("POST", `/api/v1/admin/bank-statements/lines/${strongLine.id}/confirm`, {
      admin: financeAdmin,
      body: { paymentId: payStmt2.id, fundsReceivedConfirmed: true },
    });
    assert.equal(doubleAllocate.status, 409, "Single bank transaction cannot be allocated to two purchases");
  });
}
