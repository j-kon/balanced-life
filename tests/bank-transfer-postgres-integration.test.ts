/**
 * Real PostgreSQL 16 integration tests for the Direct Bank Transfer & Payment Verification System.
 * Exercises actual Supabase Edge Function handlers & SQL transactions against a real PostgreSQL
 * database with all migrations applied.
 */
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import postgres from "postgres";
import { EdgeRouter, errorToResponse } from "../supabase/functions/_shared/http.ts";
import { registerBankTransferRoutes } from "../supabase/functions/_shared/routes/bankTransfers.ts";
import { registerAdminRoutes } from "../supabase/functions/_shared/routes/admin.ts";
import { registerAdminAuthRoutes } from "../supabase/functions/_shared/routes/adminAuth.ts";
import { registerReaderRoutes } from "../supabase/functions/_shared/routes/reader.ts";
import { registerPublicRoutes } from "../supabase/functions/_shared/routes/public.ts";
import { hashPassword } from "../supabase/functions/_shared/crypto.ts";
import {
  manualVerifyAndActivateOnlineAccess,
  signOnlineAccessPaymentQuote,
  submitBankTransferProof,
} from "../supabase/functions/_shared/bankTransfers.ts";
import { getReaderAccessSummary } from "../supabase/functions/_shared/access.ts";
import {
  enqueueAdminPaymentRequestPushJobs,
  processAdminPushQueueBatch,
  recoverMissedAdminPaymentPushJobs,
  sendAdminTestPushNotification,
  type AdminPushSendFn,
} from "../supabase/functions/_shared/notifications.ts";
import type { EdgeEnvConfig } from "../supabase/functions/_shared/config.ts";
import type { PublicAdmin, PublicUser } from "../supabase/functions/_shared/http.ts";

const PG_URL = (process.env.TEST_POSTGRES_URL || process.env.PG_INTEGRATION_DB_URL || "").trim();

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString("base64");

if (!PG_URL) {
  throw new Error(
    "TEST_POSTGRES_URL (or PG_INTEGRATION_DB_URL) is required; refusing to silently skip bank transfer PostgreSQL integration tests.",
  );
}
{
  const sql = postgres(PG_URL, {
    prepare: false,
    max: 6,
    types: {
      bigint: {
        to: 20,
        from: [20],
        serialize: (x: number | bigint | string) => String(x),
        parse: (x: string) => Number(x),
      },
    },
  });

  const router = new EdgeRouter();
  registerBankTransferRoutes(router, sql);
  registerAdminAuthRoutes(router, sql);
  registerAdminRoutes(router, sql);
  registerReaderRoutes(router, sql);
  registerPublicRoutes(router, sql);

  const testConfig: EdgeEnvConfig = {
    environment: "test",
    isProduction: false,
    appOrigin: "https://balancedlife.pages.dev",
    adminOrigin: "https://balancedlife-admin.pages.dev",
    allowedReaderOrigins: new Set(["https://balancedlife.pages.dev"]),
    allowedAdminOrigins: new Set(["https://balancedlife-admin.pages.dev"]),
    supabaseUrl: "https://test.supabase.co",
    supabaseDbUrl: PG_URL,
    adminMfaEncryptionKey: "test-mfa-encryption-key-0123456789abcdef",
    adminSessionIdleMinutes: 60,
    adminSessionMaxHours: 12,
    workerSecret: "test-worker-secret-0123456789abcdef",
    opsMonitorSecret: "test-monitor-secret-0123456789abcdef",
    cloudflareProxySecret: "",
    email: {
      enabled: false,
      configured: false,
      provider: "none",
      apiKey: "",
      webhookUrl: "",
      webhookSecret: "",
      from: "noreply@balancedlife.org",
      fromName: "The Balanced Life",
      replyTo: "support@balancedlife.org",
      domainVerified: false,
      dailyLimit: 90,
      monthlyLimit: 2700,
      transactionalReserve: 35,
    },
    security: {
      passwordResetHmacKey: "test-reset-hmac-key-0123456789abcdef0123456789abcdef",
      unsubscribeHmacKey: "test-unsub-hmac-key-0123456789abcdef0123456789abcdef",
    },
    webPush: { configured: false, publicKey: null, privateKey: "", subject: "mailto:test@example.com" },
  };

  async function invoke(
    method: string,
    path: string,
    opts?: {
      body?: unknown;
      user?: PublicUser | null;
      admin?: PublicAdmin | null;
      ip?: string;
      configOverride?: Partial<EdgeEnvConfig>;
    },
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const rawBody = opts?.body !== undefined ? JSON.stringify(opts.body) : "";
    const url = new URL(`https://api.test${path}`);
    const req = new Request(url.toString(), {
      method,
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": opts?.ip || "198.51.100.77",
      },
      body: method === "GET" || method === "HEAD" ? undefined : rawBody || undefined,
    });
    const matched = router.match(method, url.pathname);
    if (!matched) {
      return { status: 404, json: { message: "Not found" } };
    }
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
        ip: opts?.ip || "198.51.100.77",
        userAgent: "pg-bt-integration",
        setCookies,
        config: opts?.configOverride ? { ...testConfig, ...opts.configOverride } : testConfig,
        user: opts?.user ?? null,
        admin: opts?.admin ?? null,
        adminSessionTokenHash: null,
        requestId: "pg-bt-req-1",
      });
      return { status: 200, json: (data || {}) as Record<string, unknown> };
    } catch (err) {
      const resp = errorToResponse(err, setCookies, "pg-bt-req-1", url.pathname, method);
      return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
    }
  }

  let readerA: PublicUser;
  let readerB: PublicUser;
  let ownerAdmin: PublicAdmin;
  let financeAdmin: PublicAdmin;
  let unverifiedMfaAdmin: PublicAdmin;
  let ngnAccountId: number;
  let usdAccountId: number;

  before(async () => {
    const nowIso = new Date().toISOString();
    const [u1] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Adaeze Reader', 'adaeze.bt@example.com', 'hash_a', 'reader', 'active', ${nowIso})
      ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
      RETURNING id, name, email, role, status, created_at
    `;
    const [u2] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Chidi Reader', 'chidi.bt@example.com', 'hash_b', 'reader', 'active', ${nowIso})
      ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
      RETURNING id, name, email, role, status, created_at
    `;
    readerA = {
      id: Number(u1.id),
      name: String(u1.name),
      email: String(u1.email),
      role: "reader",
      status: "active",
      ageGroup: "18_25",
      guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso,
      createdAt: String(u1.created_at),
    };
    readerB = {
      id: Number(u2.id),
      name: String(u2.name),
      email: String(u2.email),
      role: "reader",
      status: "active",
      ageGroup: "18_25",
      guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso,
      createdAt: String(u2.created_at),
    };

    const [a1] = await sql`
      INSERT INTO public.admin_users (name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
      VALUES ('Owner Admin', 'owner.bt@example.com', 'hash_o', 'owner', 'active', true, ${nowIso}, ${nowIso})
      ON CONFLICT (email) DO UPDATE SET role = 'owner'
      RETURNING id, name, email, role, status, created_at
    `;
    const [a2] = await sql`
      INSERT INTO public.admin_users (name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
      VALUES ('Finance Admin', 'finance.bt@example.com', 'hash_f', 'finance_manager', 'active', true, ${nowIso}, ${nowIso})
      ON CONFLICT (email) DO UPDATE SET role = 'finance_manager'
      RETURNING id, name, email, role, status, created_at
    `;
    ownerAdmin = {
      id: Number(a1.id),
      name: String(a1.name),
      email: String(a1.email),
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
        "bulk_orders.read",
        "bulk_orders.write",
        "settings.read",
        "settings.write",
      ],
      customPermissions: [],
      lastLoginAt: nowIso,
      lastActiveAt: nowIso,
      createdAt: String(a1.created_at),
    };
    financeAdmin = {
      id: Number(a2.id),
      name: String(a2.name),
      email: String(a2.email),
      role: "finance_manager",
      status: "active",
      mfaEnabled: true,
      mfaVerified: true,
      permissions: ["payments.read", "payments.write", "bulk_orders.write"],
      customPermissions: [],
      lastLoginAt: nowIso,
      lastActiveAt: nowIso,
      createdAt: String(a2.created_at),
    };
    unverifiedMfaAdmin = {
      ...financeAdmin,
      mfaVerified: false,
    };
  });

  after(async () => {
    await sql.end({ timeout: 5 });
  });

  test("1. Seeded accounts disabled by default; Owner MFA required; bank_account_audit_logs immutable", async () => {
    const cfgBefore = await invoke("GET", "/api/v1/bank-transfers/config");
    assert.equal(cfgBefore.status, 200);
    assert.equal(cfgBefore.json.enabled, false, "Bank transfer must be disabled by default");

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
    const ngn = accounts.find((a) => a.currency === "NGN")!;
    const usd = accounts.find((a) => a.currency === "USD")!;
    const gbp = accounts.find((a) => a.currency === "GBP")!;
    assert.equal(ngn.accountNumber, "1996043204");
    assert.equal(usd.accountNumber, "2002256283");
    assert.equal(gbp.accountNumber, "2002391667");
    assert.equal(ngn.enabled, false);
    assert.equal(usd.enabled, false);
    assert.equal(gbp.enabled, false);
    ngnAccountId = ngn.id;
    usdAccountId = usd.id;

    // Non-owner cannot modify bank accounts
    const nonOwnerPatch = await invoke("PATCH", `/api/v1/admin/bank-accounts/${ngnAccountId}`, {
      admin: financeAdmin,
      body: { enabled: true },
    });
    assert.equal(nonOwnerPatch.status, 403);

    // Enable bankTransferEnabled + NGN account as MFA Owner
    await sql`
      INSERT INTO public.settings (key, value)
      VALUES ('bankTransferEnabled', 'true')
      ON CONFLICT (key) DO UPDATE SET value = 'true'
    `;
    const ownerEnable = await invoke("PATCH", `/api/v1/admin/bank-accounts/${ngnAccountId}`, {
      admin: ownerAdmin,
      body: { enabled: true },
    });
    assert.equal(ownerEnable.status, 200);

    const [auditRow] = await sql`
      SELECT id FROM public.bank_account_audit_logs WHERE bank_account_id = ${ngnAccountId} LIMIT 1
    `;
    assert.ok(auditRow?.id, "Bank account change must be audited");

    // DB immutability trigger must block UPDATE and DELETE on bank_account_audit_logs
    await assert.rejects(
      sql`UPDATE public.bank_account_audit_logs SET action = 'tampered' WHERE id = ${Number(auditRow.id)}`,
      { code: "42501" },
    );
    await assert.rejects(
      sql`DELETE FROM public.bank_account_audit_logs WHERE id = ${Number(auditRow.id)}`,
      { code: "42501" },
    );
  });

  test("2. Legacy payment bypasses are retired and blocked across digital and printed endpoints", async () => {
    const legacyDigCheckout = await invoke("POST", "/api/v1/digital-purchases/checkout", {
      user: readerA,
      body: { paymentMethod: "bank_transfer", transferReference: "OLD-REF-1" },
    });
    assert.equal(legacyDigCheckout.status, 410);

    const legacyMePurchase = await invoke("POST", "/api/v1/me/digital-edition/purchase", {
      user: readerA,
      body: { paymentMethod: "bank_transfer", transferReference: "OLD-REF-2" },
    });
    assert.equal(legacyMePurchase.status, 410);

    const legacyProof = await invoke("POST", "/api/v1/digital-purchases/1/transfer-proof", {
      user: readerA,
      body: { transferReference: "OLD-REF-3" },
    });
    assert.equal(legacyProof.status, 410);

    // Seed a bank_transfer digital_purchase and ensure legacy /reconcile approve is blocked (400)
    const nowIso = new Date().toISOString();
    const [legacyDp] = await sql`
      INSERT INTO public.digital_purchases (
        user_id, product_code, product_name, amount_kobo, currency,
        payment_method, reference, status, duration_months, created_at, updated_at
      ) VALUES (
        ${readerA.id}, 'digital_2027', '2027 Digital Edition', 350000, 'NGN',
        'bank_transfer', 'BLD-LEGACY-BYPASS-TEST', 'verifying_transfer', 12, ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;
    const legacyReconcile = await invoke("POST", `/api/v1/admin/digital-purchases/${Number(legacyDp.id)}/reconcile`, {
      admin: ownerAdmin,
      body: { action: "approve" },
    });
    assert.equal(legacyReconcile.status, 400, "Legacy reconcile MUST NOT bypass bank transfer ledger");
  });

  test("3. Strict approval controls, overpayment handling, concurrent approvals & permanent non-reusable allocations", async () => {
    // Currency protection: USD and GBP must be rejected
    const usdInit = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition", currency: "USD" },
    });
    assert.equal(usdInit.status, 400);

    // Initiate digital transfer
    const init = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(init.status, 200);
    const payment = init.json.payment as { id: number; expectedAmountKobo: number; paymentReference: string };
    assert.equal(payment.expectedAmountKobo, 350000);

    // Repeated initiation while awaiting_transfer reuses the same open payment (no conflicting duplicates)
    const repeatInit = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(repeatInit.status, 200);
    assert.equal(repeatInit.json.reused, true);
    assert.equal((repeatInit.json.payment as { id: number }).id, payment.id);

    // Cannot manually verify while status is awaiting_transfer (no payment evidence submitted)
    const prematureVerify = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "NIP-PREMATURE-01",
        verifiedAmountKobo: 350000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(prematureVerify.status, 409);

    // Spoofed receipt magic bytes rejected
    const badReceipt = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, {
      user: readerA,
      body: {
        senderName: "Adaeze Reader",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "NIP-20261201-0001",
        transferDate: "2026-12-01T09:00",
        receipt: {
          fileName: "evil.png",
          mimeType: "image/png",
          contentBase64: Buffer.from("<script>alert(1)</script>").toString("base64"),
        },
      },
    });
    assert.equal(badReceipt.status, 400);

    // Cross-reader submission blocked
    const crossSubmit = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi",
        senderBank: "Zenith",
        amountKobo: 350000,
        transactionReference: "NIP-20261201-0001",
        transferDate: "2026-12-01T09:00",
      },
    });
    assert.equal(crossSubmit.status, 403);

    // Valid proof submission with valid PNG receipt
    const goodSubmit = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, {
      user: readerA,
      body: {
        senderName: "Adaeze Reader",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "NIP-20261201-0001",
        transferDate: "2026-12-01T09:00",
        receipt: {
          fileName: "gtb-receipt.png",
          mimeType: "image/png",
          contentBase64: VALID_PNG_BASE64,
        },
      },
    });
    assert.equal(goodSubmit.status, 200);

    // Repeated initiation while submitted must be blocked (409)
    const conflictInit = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(conflictInit.status, 409);

    // Strict approval checks:
    // a) Unverified MFA admin rejected (403)
    const noMfa = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: unverifiedMfaAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "BANK-NIP-20261201-0001",
        verifiedAmountKobo: 350000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(noMfa.status, 403);

    // b) Missing verifiedAmountKobo rejected (400 — NEVER defaults silently to expectedAmountKobo!)
    const missingAmount = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "BANK-NIP-20261201-0001",
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(missingAmount.status, 400);

    // c) Missing confirmedBankTxRef rejected (400)
    const missingRef = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        verifiedAmountKobo: 350000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(missingRef.status, 400);

    // d) Wrong receivingBankAccountId rejected (400)
    const wrongAccount = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: usdAccountId,
        confirmedBankTxRef: "BANK-NIP-20261201-0001",
        verifiedAmountKobo: 350000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(wrongAccount.status, 400);

    // e) Unacknowledged overpayment rejected (400)
    const silentOverpay = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "BANK-NIP-20261201-0001",
        verifiedAmountKobo: 400000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(silentOverpay.status, 400);

    // f) Concurrent simultaneous valid approvals -> atomic & idempotent
    const [v1, v2] = await Promise.all([
      invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
        admin: financeAdmin,
        body: {
          fundsReceivedConfirmed: true,
          receivingBankAccountId: ngnAccountId,
          confirmedBankTxRef: "BANK-NIP-20261201-0001",
          verifiedAmountKobo: 350000,
          verifiedCurrency: "NGN",
          adminNotes: "Confirmed on Access Bank alert",
        },
      }),
      invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, {
        admin: ownerAdmin,
        body: {
          fundsReceivedConfirmed: true,
          receivingBankAccountId: ngnAccountId,
          confirmedBankTxRef: "BANK-NIP-20261201-0001",
          verifiedAmountKobo: 350000,
          verifiedCurrency: "NGN",
        },
      }),
    ]);
    assert.equal(v1.status, 200);
    assert.equal(v2.status, 200);
    assert.ok(v1.json.replayed === true || v2.json.replayed === true);

    const [entAfterFirst] = await sql`
      SELECT id, status, expires_at FROM public.digital_entitlements WHERE user_id = ${readerA.id}
    `;
    assert.equal(String(entAfterFirst.status), "active");
    const firstExpiresAt = String(entAfterFirst.expires_at);

    // Audit immutability: bank_transfer_audit_events cannot be mutated or deleted
    const [auditEv] = await sql`
      SELECT id FROM public.bank_transfer_audit_events WHERE payment_id = ${payment.id} LIMIT 1
    `;
    await assert.rejects(
      sql`UPDATE public.bank_transfer_audit_events SET detail = 'tampered' WHERE id = ${Number(auditEv.id)}`,
      { code: "42501" },
    );
    await assert.rejects(
      sql`DELETE FROM public.bank_transfer_audit_events WHERE id = ${Number(auditEv.id)}`,
      { code: "42501" },
    );

    // Renewal (+12 months) with explicit overpayment handling
    const initRenew = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(initRenew.status, 200);
    const renewPayment = initRenew.json.payment as { id: number };
    await invoke("POST", `/api/v1/bank-transfers/${renewPayment.id}/submit`, {
      user: readerA,
      body: {
        senderName: "Adaeze Reader",
        senderBank: "GTBank",
        amountKobo: 400000,
        transactionReference: "BANK-NIP-RENEW-0002",
        transferDate: "2026-12-01T09:10",
      },
    });
    const verifyRenew = await invoke("POST", `/api/v1/admin/bank-transfers/${renewPayment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "BANK-NIP-RENEW-0002",
        verifiedAmountKobo: 400000,
        verifiedCurrency: "NGN",
        overpaymentApproved: true,
        overpaymentHandlingNote: "Excess ₦500 queued for refund to customer GTBank",
      },
    });
    assert.equal(verifyRenew.status, 200);
    const [entAfterRenew] = await sql`
      SELECT status, expires_at FROM public.digital_entitlements WHERE user_id = ${readerA.id}
    `;
    assert.ok(String(entAfterRenew.expires_at) > firstExpiresAt, "Renewal must extend expires_at");

    // Refunding the renewal WITHOUT refundTransferConfirmed + refundReference must fail (400)
    const badRefund = await invoke("POST", `/api/v1/admin/bank-transfers/${renewPayment.id}/review`, {
      admin: ownerAdmin,
      body: { action: "refund", message: "Customer changed mind" },
    });
    assert.equal(badRefund.status, 400);

    // Refunding the renewal WITH confirmed refund transfer preserves the earlier unrelated 12-month period!
    const goodRefund = await invoke("POST", `/api/v1/admin/bank-transfers/${renewPayment.id}/review`, {
      admin: ownerAdmin,
      body: {
        action: "refund",
        message: "Renewal refunded to customer",
        refundTransferConfirmed: true,
        refundReference: "REF-NIP-20261201-999",
      },
    });
    assert.equal(goodRefund.status, 200);

    const [entAfterRenewalRefund] = await sql`
      SELECT status, expires_at FROM public.digital_entitlements WHERE user_id = ${readerA.id}
    `;
    assert.equal(String(entAfterRenewalRefund.status), "active", "Earlier paid period MUST remain active after refunding renewal");
    assert.equal(String(entAfterRenewalRefund.expires_at), firstExpiresAt, "Expiry MUST roll back to original paid period end");

    // Refunded payment CANNOT be reapproved (409)
    const reapproveRefunded = await invoke("POST", `/api/v1/admin/bank-transfers/${renewPayment.id}/verify`, {
      admin: ownerAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "BANK-NIP-NEW-9999",
        verifiedAmountKobo: 350000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(reapproveRefunded.status, 409);

    // Refunded bank transaction reference (BANK-NIP-RENEW-0002) can NEVER be reused for another purchase!
    const initReuse = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "digital_edition" },
    });
    const reusePayment = initReuse.json.payment as { id: number };
    const reuseSubmit = await invoke("POST", `/api/v1/bank-transfers/${reusePayment.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "BANK-NIP-RENEW-0002",
        transferDate: "2026-12-01T09:20",
      },
    });
    assert.equal(reuseSubmit.status, 409, "Reusing a refunded bank tx ref must be blocked at submission");

    // Even if customer submits a different ref, admin trying to allocate BANK-NIP-RENEW-0002 is blocked by permanent allocation ledger (409)
    await invoke("POST", `/api/v1/bank-transfers/${reusePayment.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi",
        senderBank: "GTBank",
        amountKobo: 350000,
        transactionReference: "CUSTOMER-TYPED-DIFF-REF",
        transferDate: "2026-12-01T09:21",
      },
    });
    const reuseAdminAlloc = await invoke("POST", `/api/v1/admin/bank-transfers/${reusePayment.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "BANK-NIP-RENEW-0002",
        verifiedAmountKobo: 350000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(reuseAdminAlloc.status, 409, "Permanent allocation ledger must block reusing refunded bank tx ref");

    // DB trigger prevents deleting bank_transaction_allocations
    await assert.rejects(
      sql`DELETE FROM public.bank_transaction_allocations WHERE payment_id = ${renewPayment.id}`,
      { code: "42501" },
    );

    // Receipt retention pruning deletes binary payload older than 90d while preserving sha256 & audit trail
    const oldIso = new Date(Date.now() - 100 * 86400_000).toISOString();
    await sql`UPDATE public.bank_transfer_receipts SET uploaded_at = ${oldIso} WHERE payment_id = ${payment.id}`;
    const pruneRes = await invoke("POST", "/api/v1/admin/bank-transfers/prune-receipts", {
      admin: ownerAdmin,
      body: { retentionDays: 90 },
    });
    assert.equal(pruneRes.status, 200);
    assert.equal(Number(pruneRes.json.prunedCount), 1);
    const [afterPrune] = await sql`
      SELECT receipt_sha256, receipt_pruned_at FROM public.bank_transfer_payments WHERE id = ${payment.id}
    `;
    assert.ok(String(afterPrune.receipt_sha256).length === 64, "SHA-256 must be preserved after receipt pruning");
    assert.ok(afterPrune.receipt_pruned_at, "receipt_pruned_at must be stamped");
  });

  test("4. Bulk order removes email-only auth (requires owner or expiring token); printed order bypass blocked + stock deducted", async () => {
    const nowIso = new Date().toISOString();

    // Guest bulk order with readerA's email but NULL user_id
    const [guestBulk] = await sql`
      INSERT INTO public.bulk_orders (
        user_id, contact_name, organization_name, organization_type,
        email, phone, quantity, preferred_format, delivery_location,
        status, unit_price_kobo, quoted_total_kobo, agreed_total_kobo,
        fulfillment_status, created_at, updated_at
      ) VALUES (
        NULL, 'Guest Coordinator', 'Youth Chapel', 'church',
        ${readerA.email}, '+2348000000000', 25, 'printed', 'Abuja',
        'quoted', 400000, 10000000, 10000000,
        'pending', ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;

    // Email-only auth by readerA (even though email matches!) MUST be rejected (403)
    const emailOnlyAttempt = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "bulk_order", bulkOrderId: Number(guestBulk.id) },
    });
    assert.equal(emailOnlyAttempt.status, 403, "Email-address-only bulk order authorization must be blocked");

    // Admin issues expiring bulk order access token
    const tokenRes = await invoke("POST", `/api/v1/admin/bulk-orders/${Number(guestBulk.id)}/access-token`, {
      admin: financeAdmin,
    });
    assert.equal(tokenRes.status, 200);
    const bulkToken = String(tokenRes.json.token);

    // Guest with valid expiring bulkOrderToken can initiate, submit, and later download receipt
    const bulkInit = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      body: { orderKind: "bulk_order", bulkOrderId: Number(guestBulk.id), bulkOrderToken: bulkToken },
    });
    assert.equal(bulkInit.status, 200);
    const bulkPay = bulkInit.json.payment as { id: number; expectedAmountKobo: number };
    assert.equal(bulkPay.expectedAmountKobo, 10000000);

    const bulkSub = await invoke("POST", `/api/v1/bank-transfers/${bulkPay.id}/submit`, {
      body: {
        senderName: "Youth Chapel Finance",
        senderBank: "Access Bank",
        amountKobo: 10000000,
        transactionReference: "NIP-BULK-100K-01",
        transferDate: "2026-12-01T09:30",
        bulkOrderToken: bulkToken,
      },
    });
    assert.equal(bulkSub.status, 200);

    const bulkVer = await invoke("POST", `/api/v1/admin/bank-transfers/${bulkPay.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "NIP-BULK-100K-01",
        verifiedAmountKobo: 10000000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(bulkVer.status, 200);

    const bulkReceipt = await invoke("GET", `/api/v1/bank-transfers/${bulkPay.id}/receipt?token=${encodeURIComponent(bulkToken)}`);
    assert.equal(bulkReceipt.status, 200);
    assert.ok(String((bulkReceipt.json.receipt as { receiptNumber: string }).receiptNumber).startsWith("BLR-"));

    // Printed order bypasses (both legacy /pay bank_transfer and admin PATCH paid/refunded) blocked
    const [printedOrder] = await sql`
      INSERT INTO public.printed_orders (
        order_number, user_id, full_name, email, phone,
        street_address, city, state, country, quantity,
        unit_price_kobo, subtotal_kobo, delivery_fee_kobo,
        delivery_quote_status, final_total_kobo, currency,
        payment_method, payment_status, fulfillment_status,
        created_at, updated_at
      ) VALUES (
        'BLP-BT-HARDENED-01', ${readerB.id}, 'Chidi Reader', ${readerB.email}, '+2348000000000',
        '10 Wuse II', 'Abuja', 'FCT', 'Nigeria', 2,
        500000, 1000000, 250000,
        'customer_approved', 1250000, 'NGN',
        'bank_transfer', 'pending', 'awaiting_payment',
        ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;

    const legacyPrintedPay = await invoke("POST", `/api/v1/printed-orders/${Number(printedOrder.id)}/pay`, {
      user: readerB,
      body: { paymentMethod: "bank_transfer", transferReference: "OLD-PRT" },
    });
    assert.equal(legacyPrintedPay.status, 410);

    const adminPrintedBypass = await invoke("PATCH", `/api/v1/admin/printed-orders/${Number(printedOrder.id)}`, {
      admin: ownerAdmin,
      body: { paymentStatus: "paid" },
    });
    assert.equal(adminPrintedBypass.status, 400);

    const initPrinted = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "printed_order", printedOrderId: Number(printedOrder.id) },
    });
    assert.equal(initPrinted.status, 200);
    const payPrinted = initPrinted.json.payment as { id: number };
    await invoke("POST", `/api/v1/bank-transfers/${payPrinted.id}/submit`, {
      user: readerB,
      body: {
        senderName: "Chidi Reader",
        senderBank: "Access Bank",
        amountKobo: 1250000,
        transactionReference: "NIP-PRINTED-HARD-01",
        transferDate: "2026-12-01T09:35",
      },
    });
    const verifyPrinted = await invoke("POST", `/api/v1/admin/bank-transfers/${payPrinted.id}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: ngnAccountId,
        confirmedBankTxRef: "NIP-PRINTED-HARD-01",
        verifiedAmountKobo: 1250000,
        verifiedCurrency: "NGN",
      },
    });
    assert.equal(verifyPrinted.status, 200);
    const [poAfter] = await sql`
      SELECT payment_status, fulfillment_status FROM public.printed_orders WHERE id = ${Number(printedOrder.id)}
    `;
    assert.equal(String(poAfter.payment_status), "paid");
    assert.equal(String(poAfter.fulfillment_status), "processing");
  });

  test("5. CSV statement reconciliation enforces destination account match, authoritative credit data & cross-import duplicate blocks", async () => {
    // Reject any lingering open readerB payment so we can cleanly test fresh statement matching
    const openB = await sql`
      SELECT id FROM public.bank_transfer_payments
      WHERE user_id = ${readerB.id} AND order_kind = 'digital_edition' AND status = 'submitted'
    `;
    for (const r of openB) {
      await invoke("POST", `/api/v1/admin/bank-transfers/${Number(r.id)}/review`, {
        admin: financeAdmin,
        body: { action: "reject", message: "Reset for statement test" },
      });
    }

    const initStmt1 = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerB,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(initStmt1.status, 200);
    const payStmt1 = initStmt1.json.payment as { id: number; paymentReference: string };

    const initStmt2 = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: readerA,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(initStmt2.status, 200);
    const payStmt2 = initStmt2.json.payment as { id: number; paymentReference: string };

    // Cross-account statement import (USD statement) CANNOT be allocated to NGN payment
    const usdCsv = [
      "Date,Credit,Reference,Narration,Sender",
      `2026-12-01,3500,USD-STMT-CROSS-1,Transfer ${payStmt1.paymentReference},Chidi`,
    ].join("\n");
    const usdImp = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: usdAccountId,
        fileName: "usd-statement.csv",
        csvText: usdCsv,
        dryRun: false,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(usdImp.status, 200);
    const usdLineId = (usdImp.json.lines as Array<{ id: number }>)[0].id;
    const crossAccountAlloc = await invoke("POST", `/api/v1/admin/bank-statements/lines/${usdLineId}/confirm`, {
      admin: financeAdmin,
      body: { paymentId: payStmt1.id, fundsReceivedConfirmed: true },
    });
    assert.equal(crossAccountAlloc.status, 400, "Cross-account statement line MUST be rejected");

    // NGN statement import detects manual permanent allocation (BANK-NIP-20261201-0001) as duplicate_transaction
    const ngnCsv = [
      "Date,Credit,Reference,Narration,Sender",
      `2026-12-01,3500,NIP-STMT-AUTH-1,Transfer ${payStmt1.paymentReference},Chidi Reader`,
      `2026-12-01,2500,NIP-STMT-MISMATCH,Transfer ${payStmt2.paymentReference},Adaeze Reader`,
      `2026-12-01,3500,BANK-NIP-20261201-0001,Already manually allocated,Adaeze`,
      `2026-12-01,9900,NIP-UNMATCHED-99,Unrelated credit,Unknown`,
    ].join("\n");

    const preview = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-dec-01.csv",
        csvText: ngnCsv,
        dryRun: true,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(preview.status, 200);
    const previewLines = preview.json.lines as Array<{ classification: string; suggestedPaymentId: number | null }>;
    assert.equal(previewLines[0].classification, "strong_match");
    assert.equal(previewLines[0].suggestedPaymentId, payStmt1.id);
    assert.equal(previewLines[1].classification, "amount_mismatch");
    assert.equal(previewLines[2].classification, "duplicate_transaction");
    assert.equal(previewLines[3].classification, "unmatched");

    const imp = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-dec-01.csv",
        csvText: ngnCsv,
        dryRun: false,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(imp.status, 200);
    const savedLines = imp.json.lines as Array<{ id: number; match_classification: string }>;
    const strongLine = savedLines.find((l) => l.match_classification === "strong_match")!;

    // Duplicate file import rejected (409)
    const dupFile = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-dec-01-dup.csv",
        csvText: ngnCsv,
        dryRun: false,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(dupFile.status, 409);

    // Authoritative statement confirmation activates payStmt1 and records permanent allocation
    const confirm1 = await invoke("POST", `/api/v1/admin/bank-statements/lines/${strongLine.id}/confirm`, {
      admin: financeAdmin,
      body: { paymentId: payStmt1.id, fundsReceivedConfirmed: true },
    });
    assert.equal(confirm1.status, 200);

    // Second allocation of SAME statement line to payStmt2 rejected (409)
    const doubleAlloc = await invoke("POST", `/api/v1/admin/bank-statements/lines/${strongLine.id}/confirm`, {
      admin: financeAdmin,
      body: { paymentId: payStmt2.id, fundsReceivedConfirmed: true },
    });
    assert.equal(doubleAlloc.status, 409);

    // Separate CSV file containing the SAME NIP-STMT-AUTH-1 reference must be flagged duplicate_transaction and cannot allocate to payStmt2
    const secondCsv = [
      "Date,Credit,Reference,Narration,Sender",
      `2026-12-01,3500,NIP-STMT-AUTH-1,Re-exported line ${payStmt2.paymentReference},Chidi Reader`,
    ].join("\n");
    const secondImp = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "access-dec-01-reexport.csv",
        csvText: secondCsv,
        dryRun: true,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(secondImp.status, 200);
    assert.equal(
      (secondImp.json.lines as Array<{ classification: string }>)[0].classification,
      "duplicate_transaction",
    );
  });

  test("6. Concurrency-safe receipt storage ceiling accounts for actual encoded base64 DB bytes", async () => {
    const nowIso = new Date().toISOString();
    const [uQuota1] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Quota Reader 1', 'quota1.bt@example.com', 'hash_q1', 'reader', 'active', ${nowIso})
      RETURNING id, name, email, role, status, created_at
    `;
    const [uQuota2] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Quota Reader 2', 'quota2.bt@example.com', 'hash_q2', 'reader', 'active', ${nowIso})
      RETURNING id, name, email, role, status, created_at
    `;
    const userQ1: PublicUser = {
      id: Number(uQuota1.id), name: String(uQuota1.name), email: String(uQuota1.email),
      role: "reader", status: "active", ageGroup: "18_25", guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso, createdAt: String(uQuota1.created_at),
    };
    const userQ2: PublicUser = {
      id: Number(uQuota2.id), name: String(uQuota2.name), email: String(uQuota2.email),
      role: "reader", status: "active", ageGroup: "18_25", guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso, createdAt: String(uQuota2.created_at),
    };

    const i1 = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: userQ1, body: { orderKind: "digital_edition" } });
    const i2 = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: userQ2, body: { orderKind: "digital_edition" } });
    const p1 = (i1.json.payment as { id: number }).id;
    const p2 = (i2.json.payment as { id: number }).id;

    // Measure current encoded DB bytes + 1 encoded PNG receipt (so 1 fits, 2 exceeds ceiling!)
    const [curUsage] = await sql`
      SELECT COALESCE(SUM(octet_length(content_base64)), 0)::bigint AS total_encoded
      FROM public.bank_transfer_receipts
    `;
    const oneEncodedBytes = Buffer.byteLength(VALID_PNG_BASE64, "utf8");
    const rawPngBytes = Buffer.from(VALID_PNG_BASE64, "base64").length;
    assert.ok(oneEncodedBytes > rawPngBytes, "Base64 encoded storage must exceed raw byte size");

    // Ceiling allows ONLY 1 additional encoded receipt, NOT 2 concurrent ones
    const tightCeiling = Number(curUsage.total_encoded) + oneEncodedBytes + 4;

    const results = await Promise.allSettled([
      submitBankTransferProof(sql, {
        paymentId: p1,
        userId: userQ1.id,
        ip: "198.51.100.81",
        senderName: "Quota Reader 1",
        senderBank: "GTBank",
        submittedAmountKobo: 350000,
        transactionReference: "NIP-QUOTA-CONC-1",
        transferDate: "2026-12-01T10:00",
        receipt: { fileName: "q1.png", mimeType: "image/png", contentBase64: VALID_PNG_BASE64 },
        maxStorageBytes: tightCeiling,
      }),
      submitBankTransferProof(sql, {
        paymentId: p2,
        userId: userQ2.id,
        ip: "198.51.100.82",
        senderName: "Quota Reader 2",
        senderBank: "GTBank",
        submittedAmountKobo: 350000,
        transactionReference: "NIP-QUOTA-CONC-2",
        transferDate: "2026-12-01T10:00",
        receipt: { fileName: "q2.png", mimeType: "image/png", contentBase64: VALID_PNG_BASE64 },
        maxStorageBytes: tightCeiling,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    assert.equal(fulfilled.length, 1, "Exactly one concurrent receipt upload should fit within the encoded storage ceiling");
    assert.equal(rejected.length, 1, "Second concurrent upload must be rejected with 507");
    assert.equal((rejected[0].reason as { statusCode?: number })?.statusCode, 507);
  });

  test("7. Refunding an earlier subscription period while a subsequent paid period remains active locks the unpaid gap", async () => {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const [uGap] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Gap Reader', 'gap.bt@example.com', 'hash_gap', 'reader', 'active', ${nowIso})
      RETURNING id, name, email, role, status, created_at
    `;
    const gapUser: PublicUser = {
      id: Number(uGap.id), name: String(uGap.name), email: String(uGap.email),
      role: "reader", status: "active", ageGroup: "18_25", guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso, createdAt: String(uGap.created_at),
    };

    // Purchase Period 1 (active now)
    const i1 = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: gapUser, body: { orderKind: "digital_edition" } });
    const pay1Id = (i1.json.payment as { id: number }).id;
    await invoke("POST", `/api/v1/bank-transfers/${pay1Id}/submit`, {
      user: gapUser,
      body: { senderName: "Gap Reader", senderBank: "Access Bank", amountKobo: 350000, transactionReference: "NIP-GAP-P1", transferDate: "2026-12-01T10:05" },
    });
    const v1 = await invoke("POST", `/api/v1/admin/bank-transfers/${pay1Id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: true, receivingBankAccountId: ngnAccountId, confirmedBankTxRef: "NIP-GAP-P1", verifiedAmountKobo: 350000, verifiedCurrency: "NGN" },
    });
    assert.equal(v1.status, 200);

    // Force Period 1 to already be active today (starts_at = yesterday, ends_at = +12m from yesterday)
    const yesterdayIso = new Date(nowMs - 86400_000).toISOString();
    const p1EndIso = new Date(nowMs + 364 * 86400_000).toISOString();
    await sql`
      UPDATE public.digital_entitlement_periods
      SET period_starts_at = ${yesterdayIso}, period_ends_at = ${p1EndIso}
      WHERE bank_transfer_payment_id = ${pay1Id}
    `;
    await sql`
      UPDATE public.digital_entitlements
      SET starts_at = ${yesterdayIso}, expires_at = ${p1EndIso}
      WHERE user_id = ${gapUser.id}
    `;

    // Purchase Period 2 (renewal: [p1EndIso .. p1EndIso + 12m])
    const i2 = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: gapUser, body: { orderKind: "digital_edition" } });
    const pay2Id = (i2.json.payment as { id: number }).id;
    await invoke("POST", `/api/v1/bank-transfers/${pay2Id}/submit`, {
      user: gapUser,
      body: { senderName: "Gap Reader", senderBank: "Access Bank", amountKobo: 350000, transactionReference: "NIP-GAP-P2", transferDate: "2026-12-01T10:06" },
    });
    const v2 = await invoke("POST", `/api/v1/admin/bank-transfers/${pay2Id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: true, receivingBankAccountId: ngnAccountId, confirmedBankTxRef: "NIP-GAP-P2", verifiedAmountKobo: 350000, verifiedCurrency: "NGN" },
    });
    assert.equal(v2.status, 200);

    // Reader currently has active access
    const accessBefore = await getReaderAccessSummary(sql, gapUser.id);
    assert.equal(accessBefore.hasAccess, true);

    // Now refund EARLIER Period 1 while subsequent Period 2 remains active!
    const refP1 = await invoke("POST", `/api/v1/admin/bank-transfers/${pay1Id}/review`, {
      admin: ownerAdmin,
      body: {
        action: "refund",
        message: "Refunded initial period only",
        refundTransferConfirmed: true,
        refundReference: "REF-GAP-P1-001",
      },
    });
    assert.equal(refP1.status, 200);

    // Entitlement MUST advance starts_at to Period 2's future start, locking access during the unpaid gap!
    const [entAfter] = await sql`
      SELECT status, starts_at, expires_at FROM public.digital_entitlements WHERE user_id = ${gapUser.id}
    `;
    assert.equal(String(entAfter.starts_at), p1EndIso, "starts_at must move to Period 2 start so unpaid gap is never accessible");
    const accessDuringGap = await getReaderAccessSummary(sql, gapUser.id);
    assert.equal(accessDuringGap.status, "scheduled", "Access during refunded unpaid gap must be 'scheduled' (locked)");
    assert.equal(accessDuringGap.hasAccess, false, "Unpaid gap must NOT grant content access");
  });

  test("8. Referenced bank account identity cannot be mutated; versioned replacement account preserves history", async () => {
    // Attempting to modify account_number / bank_name / account_name on referenced NGN account must fail (409 via API)
    const mutateRes = await invoke("PATCH", `/api/v1/admin/bank-accounts/${ngnAccountId}`, {
      admin: ownerAdmin,
      body: { accountNumber: "9999999999", accountName: "Tampered Name" },
    });
    assert.equal(mutateRes.status, 409, "Modifying identity of a referenced bank account must be blocked");

    // Direct SQL UPDATE of referenced bank account identity must ALSO be blocked by DB trigger (42501)
    await assert.rejects(
      sql`UPDATE public.bank_accounts SET account_number = '9999999999' WHERE id = ${ngnAccountId}`,
      { code: "42501" },
    );

    // Create a versioned replacement account via POST /replace
    const replaceRes = await invoke("POST", `/api/v1/admin/bank-accounts/${ngnAccountId}/replace`, {
      admin: ownerAdmin,
      body: {
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult Enterprises",
        accountNumber: "1996043205",
        enabled: true,
        isDefault: true,
      },
    });
    assert.equal(replaceRes.status, 200);
    const prevAcc = replaceRes.json.previousAccount as { id: number; enabled: boolean; accountNumber: string };
    const nextAcc = replaceRes.json.account as { id: number; version: number; replacesBankAccountId: number; enabled: boolean; accountNumber: string };
    assert.equal(prevAcc.id, ngnAccountId);
    assert.equal(prevAcc.enabled, false, "Old account must be disabled upon replacement");
    assert.equal(prevAcc.accountNumber, "1996043204", "Old account number must remain intact for historical audit");
    assert.equal(nextAcc.version, 2);
    assert.equal(nextAcc.replacesBankAccountId, ngnAccountId);
    assert.equal(nextAcc.accountNumber, "1996043205");

    // Switch ngnAccountId to the new active replacement for remaining tests
    ngnAccountId = nextAcc.id;
  });

  test("9. Permanent transaction allocation handles missing and inconsistent bank statement references", async () => {
    const nowIso = new Date().toISOString();
    const [uStmt] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Stmt Ref Reader', 'stmtref.bt@example.com', 'hash_sr', 'reader', 'active', ${nowIso})
      RETURNING id, name, email, role, status, created_at
    `;
    const srUser: PublicUser = {
      id: Number(uStmt.id), name: String(uStmt.name), email: String(uStmt.email),
      role: "reader", status: "active", ageGroup: "18_25", guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso, createdAt: String(uStmt.created_at),
    };

    const i1 = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: srUser, body: { orderKind: "digital_edition" } });
    const p1 = i1.json.payment as { id: number; paymentReference: string };

    // CSV with MISSING reference column value (empty Reference) — must still allocate permanently via statement_line_fingerprint
    const missingRefCsv = [
      "Date,Credit,Reference,Narration,Sender",
      `2026-12-01,3500,,NIP TRANSFER ${p1.paymentReference} FROM STMT READER,Stmt Ref Reader`,
    ].join("\n");

    const imp1 = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "missing-ref-stmt.csv",
        csvText: missingRefCsv,
        dryRun: false,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(imp1.status, 200);
    const missingRefLine = (imp1.json.lines as Array<{ id: number; match_classification: string }>)[0];
    assert.equal(missingRefLine.match_classification, "strong_match");

    const conf1 = await invoke("POST", `/api/v1/admin/bank-statements/lines/${missingRefLine.id}/confirm`, {
      admin: financeAdmin,
      body: { paymentId: p1.id, fundsReceivedConfirmed: true },
    });
    assert.equal(conf1.status, 200);

    // Re-exporting the same missing-ref credit with slightly different whitespace/punctuation must be classified duplicate_transaction!
    const reexportMissingRefCsv = [
      "Date,Credit,Reference,Narration,Sender",
      `2026-12-01,3500,,NIP   TRANSFER   ${p1.paymentReference}   FROM STMT READER,Stmt Ref Reader`,
    ].join("\n");
    const dryReexport = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "missing-ref-reexport.csv",
        csvText: reexportMissingRefCsv,
        dryRun: true,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(dryReexport.status, 200);
    assert.equal(
      (dryReexport.json.lines as Array<{ classification: string }>)[0].classification,
      "duplicate_transaction",
      "Missing-reference statement line must be permanently allocated via canonical fingerprint",
    );

    // Inconsistent formatting ("NIP/77-88-99" vs "NIP 778899") must also collide on normalized_bank_tx_ref
    const i2 = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: srUser, body: { orderKind: "digital_edition" } });
    const p2 = i2.json.payment as { id: number };
    await invoke("POST", `/api/v1/bank-transfers/${p2.id}/submit`, {
      user: srUser,
      body: { senderName: "Stmt Ref Reader", senderBank: "GTBank", amountKobo: 350000, transactionReference: "NIP/77-88-99", transferDate: "2026-12-01T10:15" },
    });
    const v2 = await invoke("POST", `/api/v1/admin/bank-transfers/${p2.id}/verify`, {
      admin: financeAdmin,
      body: { fundsReceivedConfirmed: true, receivingBankAccountId: ngnAccountId, confirmedBankTxRef: "NIP/77-88-99", verifiedAmountKobo: 350000, verifiedCurrency: "NGN" },
    });
    assert.equal(v2.status, 200);

    const inconsistentCsv = [
      "Date,Credit,Reference,Narration,Sender",
      "2026-12-01,3500,NIP 778899,Inconsistent spacing re-import,Stmt Ref Reader",
    ].join("\n");
    const dryInconsistent = await invoke("POST", "/api/v1/admin/bank-statements/import", {
      admin: financeAdmin,
      body: {
        bankAccountId: ngnAccountId,
        fileName: "inconsistent-ref.csv",
        csvText: inconsistentCsv,
        dryRun: true,
        columnMap: { dateColumn: "Date", creditColumn: "Credit", referenceColumn: "Reference", narrationColumn: "Narration", senderColumn: "Sender" },
      },
    });
    assert.equal(dryInconsistent.status, 200);
    assert.equal(
      (dryInconsistent.json.lines as Array<{ classification: string }>)[0].classification,
      "duplicate_transaction",
      "Inconsistently formatted bank ref must normalize to same permanent allocation",
    );
  });

  test("10. Concurrent settlements for two distinct payments of the same reader preserve all 24 months without overwriting periods", async () => {
    const nowIso = new Date().toISOString();
    const [uConc] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Concurrent Reader', 'conc.bt@example.com', 'hash_c', 'reader', 'active', ${nowIso})
      RETURNING id, name, email, role, status, created_at
    `;
    const concUserId = Number(uConc.id);

    // Seed two distinct submitted digital bank transfer payments for the SAME fresh reader (no entitlement row yet!)
    const [dp1] = await sql`
      INSERT INTO public.digital_purchases (
        user_id, product_code, product_name, amount_kobo, currency,
        payment_method, reference, status, duration_months, created_at, updated_at
      ) VALUES (
        ${concUserId}, 'digital_2027', '2027 Digital Edition', 350000, 'NGN',
        'bank_transfer', 'BLT-CONC-SAME-1', 'verifying_transfer', 12, ${nowIso}, ${nowIso}
      ) RETURNING id
    `;
    const [dp2] = await sql`
      INSERT INTO public.digital_purchases (
        user_id, product_code, product_name, amount_kobo, currency,
        payment_method, reference, status, duration_months, created_at, updated_at
      ) VALUES (
        ${concUserId}, 'digital_2027', '2027 Digital Edition', 350000, 'NGN',
        'bank_transfer', 'BLT-CONC-SAME-2', 'verifying_transfer', 12, ${nowIso}, ${nowIso}
      ) RETURNING id
    `;
    const [btp1] = await sql`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, user_id, digital_purchase_id,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, submitted_amount_kobo, status,
        sender_name, sender_bank, transaction_reference, normalized_tx_ref,
        submitted_at, submission_count, created_at, updated_at
      ) VALUES (
        'BLT-CONC-SAME-1', 'digital_edition', ${concUserId}, ${Number(dp1.id)},
        ${ngnAccountId}, 'Concurrent Reader', 'conc.bt@example.com',
        350000, 'NGN', 350000, 'submitted',
        'Concurrent Reader', 'GTBank', 'NIP-CONC-USER-1', 'NIPCONCUSER1',
        ${nowIso}, 1, ${nowIso}, ${nowIso}
      ) RETURNING id
    `;
    const [btp2] = await sql`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, user_id, digital_purchase_id,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, submitted_amount_kobo, status,
        sender_name, sender_bank, transaction_reference, normalized_tx_ref,
        submitted_at, submission_count, created_at, updated_at
      ) VALUES (
        'BLT-CONC-SAME-2', 'digital_edition', ${concUserId}, ${Number(dp2.id)},
        ${ngnAccountId}, 'Concurrent Reader', 'conc.bt@example.com',
        350000, 'NGN', 350000, 'submitted',
        'Concurrent Reader', 'GTBank', 'NIP-CONC-USER-2', 'NIPCONCUSER2',
        ${nowIso}, 1, ${nowIso}, ${nowIso}
      ) RETURNING id
    `;

    // Verify BOTH payments concurrently in Promise.all
    const [res1, res2] = await Promise.all([
      invoke("POST", `/api/v1/admin/bank-transfers/${Number(btp1.id)}/verify`, {
        admin: financeAdmin,
        body: {
          fundsReceivedConfirmed: true,
          receivingBankAccountId: ngnAccountId,
          confirmedBankTxRef: "NIP-CONC-USER-1",
          verifiedAmountKobo: 350000,
          verifiedCurrency: "NGN",
        },
      }),
      invoke("POST", `/api/v1/admin/bank-transfers/${Number(btp2.id)}/verify`, {
        admin: ownerAdmin,
        body: {
          fundsReceivedConfirmed: true,
          receivingBankAccountId: ngnAccountId,
          confirmedBankTxRef: "NIP-CONC-USER-2",
          verifiedAmountKobo: 350000,
          verifiedCurrency: "NGN",
        },
      }),
    ]);

    assert.equal(res1.status, 200);
    assert.equal(res2.status, 200);

    const periods = await sql`
      SELECT period_starts_at, period_ends_at, status
      FROM public.digital_entitlement_periods
      WHERE user_id = ${concUserId} AND status = 'active'
      ORDER BY period_starts_at ASC
    `;
    assert.equal(periods.length, 2, "Both concurrent paid periods must be preserved");
    assert.equal(
      String(periods[1].period_starts_at),
      String(periods[0].period_ends_at),
      "Second period must stack directly onto the end of the first period (no overlap/loss)",
    );

    const [ent] = await sql`
      SELECT starts_at, expires_at, renewal_count FROM public.digital_entitlements WHERE user_id = ${concUserId}
    `;
    const totalDays = (Date.parse(String(ent.expires_at)) - Date.parse(String(ent.starts_at))) / 86400_000;
    assert.ok(totalDays >= 725, `Expected full 24-month entitlement (~730d), got ${totalDays.toFixed(1)}d`);
    assert.equal(Number(ent.renewal_count), 1);
  });

  test("11. /me/digital-edition maps camelCase purchase details, resumes clarification_requested, and safely cancels unsubmitted checkout while retaining audit history", async () => {
    const nowIso = new Date().toISOString();
    const [resumeUserRow] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, age_group, created_at, updated_at)
      VALUES ('Resume Tester', 'resume-tester@example.com', 'hash', 'reader', 'active', 'adult_mentor', ${nowIso}, ${nowIso})
      RETURNING id, name, email
    `;
    const resumeUser: PublicUser = {
      id: Number(resumeUserRow.id),
      name: String(resumeUserRow.name),
      email: String(resumeUserRow.email),
      role: "reader",
      status: "active",
      ageGroup: "adult_mentor",
      guardianConsentConfirmed: true,
      onboardingCompletedAt: nowIso,
      createdAt: nowIso,
    };

    const init = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: resumeUser,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(init.status, 200);
    const payment = init.json.payment as { id: number; paymentReference: string };

    // Admin requests clarification before submission
    const clar = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/review`, {
      admin: financeAdmin,
      body: {
        action: "request_clarification",
        message: "Please confirm your transfer reference and upload a clear receipt.",
      },
    });
    assert.equal(clar.status, 200);

    // /me/digital-edition returns properly mapped camelCase purchase + linked bankTransferStatus
    const meDig = await invoke("GET", "/api/v1/me/digital-edition", { user: resumeUser });
    assert.equal(meDig.status, 200);
    const purchases = meDig.json.purchases as Array<Record<string, unknown>>;
    assert.equal(purchases.length, 1);
    assert.equal(purchases[0].reference, payment.paymentReference);
    assert.equal(purchases[0].amountKobo, 350000);
    assert.equal(purchases[0].paymentMethod, "bank_transfer");
    assert.ok(typeof purchases[0].createdAt === "string" && purchases[0].createdAt.length > 0);
    assert.equal(purchases[0].bankTransferId, payment.id);
    assert.equal(purchases[0].bankTransferStatus, "clarification_requested");
    assert.equal(
      purchases[0].clarificationMessage,
      "Please confirm your transfer reference and upload a clear receipt.",
    );

    // Calling initiate while clarification_requested cleanly resumes the existing reference
    const resumed = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: resumeUser,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(resumed.status, 200);
    assert.equal(resumed.json.reused, true);
    assert.equal((resumed.json.payment as { id: number }).id, payment.id);

    // Safe cancellation before submission retains both records and logs an audit event
    const cancelled = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/cancel`, {
      user: resumeUser,
      body: { reason: "Did not transfer yet; restarting checkout." },
    });
    assert.equal(cancelled.status, 200);

    const [btpAfter] = await sql`SELECT status, payment_reference FROM public.bank_transfer_payments WHERE id = ${payment.id}`;
    assert.equal(btpAfter.status, "cancelled");
    assert.equal(btpAfter.payment_reference, payment.paymentReference);

    const [dpAfter] = await sql`SELECT status FROM public.digital_purchases WHERE reference = ${payment.paymentReference}`;
    assert.equal(dpAfter.status, "failed");

    const auditRows = await sql`
      SELECT event_type, from_status, to_status
      FROM public.bank_transfer_audit_events
      WHERE payment_id = ${payment.id} AND event_type = 'cancelled_by_customer'
    `;
    assert.equal(auditRows.length, 1);
    assert.equal(auditRows[0].from_status, "clarification_requested");
    assert.equal(auditRows[0].to_status, "cancelled");

    // Restarting after cancellation generates a fresh reference without deleting the old one
    const restarted = await invoke("POST", "/api/v1/bank-transfers/initiate", {
      user: resumeUser,
      body: { orderKind: "digital_edition" },
    });
    assert.equal(restarted.status, 200);
    assert.equal(restarted.json.reused, false);
    const freshPayment = restarted.json.payment as { id: number; paymentReference: string };
    assert.notEqual(freshPayment.id, payment.id);

    // Once transfer proof is submitted, cancellation MUST be blocked (409)
    const sub = await invoke("POST", `/api/v1/bank-transfers/${freshPayment.id}/submit`, {
      user: resumeUser,
      body: {
        senderName: "Resume Tester",
        senderBank: "Access Bank",
        amountKobo: 350000,
        transactionReference: "NIP-RESUME-SUBMIT-001",
        transferDate: "2026-12-08T05:00",
      },
    });
    assert.equal(sub.status, 200);

    const blockedCancel = await invoke("POST", `/api/v1/bank-transfers/${freshPayment.id}/cancel`, {
      user: resumeUser,
      body: {},
    });
    assert.equal(blockedCancel.status, 409);
  });
  test("12. Receipt-first submission needs no transcribed bank reference and still requires verified funds", async () => {
    const now = new Date().toISOString();
    const [row] = await sql`INSERT INTO public.users (name,email,password_hash,role,status,created_at)
      VALUES ('Receipt Reader','receipt-first@example.com','hash','reader','active',${now}) RETURNING id`;
    const reader = { ...readerA, id: Number(row.id), email: "receipt-first@example.com" };
    const init = await invoke("POST", "/api/v1/bank-transfers/initiate", { user: reader, body: { orderKind: "digital_edition" } });
    assert.equal(init.status, 200);
    const payment = init.json.payment as { id: number; bankAccountId: number };
    const body = { senderName: "Receipt Reader", amountKobo: 350000, transferDate: now };
    const missing = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, { user: reader, body });
    assert.equal(missing.status, 400);
    const proof = { ...body, receipt: { fileName: "receipt.png", mimeType: "image/png", contentBase64: VALID_PNG_BASE64 } };
    const forbidden = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, { user: readerB, body: proof });
    assert.equal(forbidden.status, 403);
    const submitted = await invoke("POST", `/api/v1/bank-transfers/${payment.id}/submit`, { user: reader, body: proof });
    assert.equal(submitted.status, 200, JSON.stringify(submitted.json));
    assert.equal((submitted.json.payment as {status: string}).status, "submitted");
    const rights = await sql`SELECT id FROM public.digital_entitlements WHERE user_id=${reader.id}`;
    assert.equal(rights.length, 0, "Receipt alone must never grant access");
    const verifyBody = { fundsReceivedConfirmed: true, receivingBankAccountId: payment.bankAccountId, verifiedAmountKobo: 350000, verifiedCurrency: "NGN" };
    const noRef = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, { admin: financeAdmin, body: verifyBody });
    assert.equal(noRef.status, 400);
    const approved = await invoke("POST", `/api/v1/admin/bank-transfers/${payment.id}/verify`, { admin: financeAdmin, body: { ...verifyBody, confirmedBankTxRef: "BANK-RECEIPT-FIRST-UNIQUE" } });
    assert.equal(approved.status, 200, JSON.stringify(approved.json));
    const entitled = await sql`SELECT id FROM public.digital_entitlements WHERE user_id=${reader.id}`;
    assert.equal(entitled.length, 1);
  });

  test("13. Domiciliary vs domestic account completeness, confirmed NGN/USD/GBP pricing, and 3-country selector availability", async () => {
    // Initially only Nigeria is enabled; /api/v1/config MUST still return all 3 countries (NG, US, GB) with defaultCountry='NG'
    // and clearly mark disabled US & GB as available=false with bankAccount=null (never silently hiding them or leaking disabled details)
    const cfgBefore = await invoke("GET", "/api/v1/config");
    assert.equal(cfgBefore.status, 200);
    const oaBefore = cfgBefore.json.onlineAccessPayment as {
      enabled: boolean;
      defaultCountry: string;
      whatsappDisplay: string;
      countries: Array<{
        country: string;
        currency: string;
        available: boolean;
        priceMinor: number | null;
        formattedPrice: string;
        bankAccount: Record<string, unknown> | null;
      }>;
    };
    assert.equal(oaBefore.enabled, true);
    assert.equal(oaBefore.defaultCountry, "NG");
    assert.deepEqual(
      oaBefore.countries.map((c) => c.country),
      ["NG", "US", "GB"],
      "Homepage config must always list Nigeria, United States, and United Kingdom",
    );
    assert.equal(oaBefore.countries[0].available, true);
    assert.equal(oaBefore.countries[0].formattedPrice, "₦3,500");
    assert.equal(oaBefore.countries[1].available, false);
    assert.equal(oaBefore.countries[1].priceMinor, 500);
    assert.equal(oaBefore.countries[1].formattedPrice, "$5.00");
    assert.equal(oaBefore.countries[1].bankAccount, null);
    assert.equal(oaBefore.countries[2].available, false);
    assert.equal(oaBefore.countries[2].priceMinor, 400);
    assert.equal(oaBefore.countries[2].formattedPrice, "£4.00");
    assert.equal(oaBefore.countries[2].bankAccount, null);

    // Domestic US account WITHOUT ABA routing number MUST still be rejected when enabling (400)
    const badDomesticUs = await invoke("POST", "/api/v1/admin/bank-accounts", {
      admin: ownerAdmin,
      body: {
        country: "US",
        currency: "USD",
        accountRail: "us_domestic",
        bankName: "Mercury Bank",
        accountName: "Cossy Teens Consult",
        accountNumber: "9988776655",
        routingNumber: "",
        enabled: true,
      },
    });
    assert.equal(badDomesticUs.status, 400, "Enabling domestic US account without ABA routing number must fail");

    // Domestic UK account WITHOUT sort code MUST still be rejected when enabling (400)
    const badDomesticUk = await invoke("POST", "/api/v1/admin/bank-accounts", {
      admin: ownerAdmin,
      body: {
        country: "GB",
        currency: "GBP",
        accountRail: "uk_domestic",
        bankName: "Barclays UK",
        accountName: "Cossy Teens Consult",
        accountNumber: "88776655",
        sortCode: "",
        enabled: true,
      },
    });
    assert.equal(badDomesticUk.status, 400, "Enabling domestic UK account without UK sort code must fail");

    // Reusing existing seeded Access Bank USD (2002256283) & GBP (2002391667) domiciliary accounts:
    // Both must enable cleanly WITHOUT requiring US ABA routing or UK sort code!
    const existingAccs = await invoke("GET", "/api/v1/admin/bank-accounts", { admin: ownerAdmin });
    const gbpAcc = (existingAccs.json.accounts as Array<{ id: number; currency: string; accountNumber: string; accountRail: string }>)
      .find((a) => a.currency === "GBP" && a.accountNumber === "2002391667")!;
    assert.equal(gbpAcc.accountRail, "domiciliary");

    const enableUsdDom = await invoke("PATCH", `/api/v1/admin/bank-accounts/${usdAccountId}`, {
      admin: ownerAdmin,
      body: { enabled: true },
    });
    assert.equal(enableUsdDom.status, 200, JSON.stringify(enableUsdDom.json));

    const enableGbpDom = await invoke("PATCH", `/api/v1/admin/bank-accounts/${gbpAcc.id}`, {
      admin: ownerAdmin,
      body: { enabled: true },
    });
    assert.equal(enableGbpDom.status, 200, JSON.stringify(enableGbpDom.json));

    // /api/v1/config now exposes ALL 3 countries as available with confirmed prices and Access Bank account numbers
    const cfgAll = await invoke("GET", "/api/v1/config");
    assert.equal(cfgAll.status, 200);
    const oaAll = cfgAll.json.onlineAccessPayment as {
      defaultCountry: string;
      countries: Array<{
        country: string;
        currency: string;
        available: boolean;
        priceMinor: number;
        formattedPrice: string;
        bankAccount: { accountNumber: string; accountRail: string; bankName: string; accountName: string } | null;
      }>;
    };
    assert.equal(oaAll.defaultCountry, "NG");
    assert.equal(oaAll.countries.every((c) => c.available), true);
    assert.equal(oaAll.countries[1].formattedPrice, "$5.00");
    assert.equal(oaAll.countries[1].bankAccount?.accountNumber, "2002256283");
    assert.equal(oaAll.countries[1].bankAccount?.accountRail, "domiciliary");
    assert.equal(oaAll.countries[2].formattedPrice, "£4.00");
    assert.equal(oaAll.countries[2].bankAccount?.accountNumber, "2002391667");
    assert.equal(oaAll.countries[2].bankAccount?.accountRail, "domiciliary");

    // Admin can still update pricing dynamically via PUT /api/v1/admin/payment-settings and preview updates live
    const putSettings = await invoke("PUT", "/api/v1/admin/payment-settings", {
      admin: ownerAdmin,
      body: {
        digitalEditionPriceKobo: 350000,
        digitalPriceUsdCents: 500,
        digitalPriceGbpPence: 400,
        whatsappSupportNumber: "+2349055002143",
        whatsappSupportDisplay: "0905 500 2143",
      },
    });
    assert.equal(putSettings.status, 200, JSON.stringify(putSettings.json));
    const preview = putSettings.json.customerPreview as {
      countries: Array<{ country: string; available: boolean }>;
    };
    assert.deepEqual(
      preview.countries.map((c) => `${c.country}:${c.available}`),
      ["NG:true", "US:true", "GB:true"],
    );
  });

  test("14. Streamlined manual activation provisions new customers without emailing passwords, activates existing customers, renews +12 months, and supports USD/GBP & filtering", async () => {
    const newCustomerEmail = "whatsapp-new-reader@example.com";
    const idempNew = "manual-new-cust-001";

    // Unauthorized (no admin) must fail 401
    const unauth = await invoke("POST", "/api/v1/admin/payments/manual-activate", {
      body: {
        customerEmail: newCustomerEmail,
        paymentCountry: "NG",
        currency: "NGN",
        amountMinor: 350000,
        transactionReference: "WA-NIP-NEW-001",
        paymentDate: "2026-12-10",
      },
    });
    assert.equal(unauth.status, 401);

    // 1. New customer activation (Nigeria NGN ₦3,500)
    const actNew = await invoke("POST", "/api/v1/admin/payments/manual-activate", {
      admin: financeAdmin,
      body: {
        customerEmail: newCustomerEmail,
        customerName: "Zainab WhatsApp Reader",
        paymentCountry: "NG",
        currency: "NGN",
        amountMinor: 350000,
        transactionReference: "WA-NIP-NEW-001",
        paymentDate: "2026-12-10",
        adminNotes: "Verified Access Bank alert via WhatsApp receipt",
        idempotencyKey: idempNew,
        receipt: {
          fileName: "whatsapp-receipt.png",
          mimeType: "image/png",
          contentBase64: VALID_PNG_BASE64,
        },
      },
    });
    assert.equal(actNew.status, 200, JSON.stringify(actNew.json));
    assert.equal(actNew.json.accountCreated, true);
    assert.equal(actNew.json.replayed, false);
    assert.equal(actNew.json.emailTemplate, "online_access_account_setup");
    assert.equal("password" in actNew.json, false, "Plaintext password must NEVER be returned");

    const newUserId = Number((actNew.json.user as { id: number }).id);
    const [newUserRow] = await sql`SELECT password_hash FROM public.users WHERE id = ${newUserId}`;
    assert.ok(String(newUserRow.password_hash).includes(":"), "Provisioned account must have secure hashed password");

    // Secure single-use setup code issued in password_reset_codes
    const setupCodes = await sql`
      SELECT id, expires_at, status FROM public.password_reset_codes
      WHERE user_id = ${newUserId} AND status = 'active'
    `;
    assert.equal(setupCodes.length, 1, "New customer must receive a secure single-use setup verification code");

    // Verify 12-month entitlement created
    const [newEnt] = await sql`
      SELECT status, starts_at, expires_at FROM public.digital_entitlements WHERE user_id = ${newUserId}
    `;
    assert.ok(["active", "scheduled"].includes(String(newEnt.status)));
    const newDays = (Date.parse(String(newEnt.expires_at)) - Date.parse(String(newEnt.starts_at))) / 86400_000;
    assert.ok(newDays >= 364 && newDays <= 367, `Expected 12-month window, got ${newDays}`);

    // Idempotent replay with same idempotencyKey returns replayed=true without duplicate payment or renewal
    const replayNew = await invoke("POST", "/api/v1/admin/payments/manual-activate", {
      admin: financeAdmin,
      body: {
        customerEmail: newCustomerEmail,
        paymentCountry: "NG",
        currency: "NGN",
        amountMinor: 350000,
        transactionReference: "WA-NIP-NEW-001",
        paymentDate: "2026-12-10",
        idempotencyKey: idempNew,
      },
    });
    assert.equal(replayNew.status, 200);
    assert.equal(replayNew.json.replayed, true);

    // Duplicate transaction reference (even with different formatting & different email) MUST fail with 409!
    const dupTx = await invoke("POST", "/api/v1/admin/payments/manual-activate", {
      admin: financeAdmin,
      body: {
        customerEmail: "someone-else@example.com",
        paymentCountry: "NG",
        currency: "NGN",
        amountMinor: 350000,
        transactionReference: "wa nip new 001",
        paymentDate: "2026-12-10",
      },
    });
    assert.equal(dupTx.status, 409, "Duplicate bank transaction reference must be blocked with 409 Conflict");

    // 2. Renewal for existing subscriber (+12 calendar months) via US/USD ($5.00)
    const firstExpires = String(newEnt.expires_at);
    const renewUsd = await invoke("POST", "/api/v1/admin/payments/manual-activate", {
      admin: financeAdmin,
      body: {
        customerEmail: newCustomerEmail,
        paymentCountry: "US",
        currency: "USD",
        amountMinor: 500,
        transactionReference: "ACH-US-20261210-001",
        paymentDate: "2026-12-10",
        adminNotes: "US renewal verified",
      },
    });
    assert.equal(renewUsd.status, 200, JSON.stringify(renewUsd.json));
    assert.equal(renewUsd.json.accountCreated, false);
    assert.equal(renewUsd.json.isRenewal, true);
    assert.equal(renewUsd.json.emailTemplate, "online_access_renewed");

    const [renewedEnt] = await sql`
      SELECT expires_at, renewal_count FROM public.digital_entitlements WHERE user_id = ${newUserId}
    `;
    assert.ok(String(renewedEnt.expires_at) > firstExpires, "Renewal must extend expiry by 12 months");
    assert.equal(Number(renewedEnt.renewal_count), 1);

    // 3. International UK/GBP (£4.00) payment for an existing reader with no active entitlement grants identical 12-month access
    const existingNoAccessEmail = "existing-uk-reader@example.com";
    const nowIso = new Date().toISOString();
    const [ukUser] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at)
      VALUES ('Existing UK Reader', ${existingNoAccessEmail}, 'existing_salt:existing_hash', 'reader', 'active', ${nowIso})
      RETURNING id
    `;
    const actUk = await invoke("POST", "/api/v1/admin/payments/manual-activate", {
      admin: financeAdmin,
      body: {
        customerEmail: existingNoAccessEmail,
        paymentCountry: "GB",
        currency: "GBP",
        amountMinor: 400,
        transactionReference: "FPS-UK-20261210-001",
        paymentDate: "2026-12-10",
      },
    });
    assert.equal(actUk.status, 200, JSON.stringify(actUk.json));
    assert.equal(actUk.json.accountCreated, false);
    assert.equal(actUk.json.isRenewal, false);
    assert.equal(actUk.json.emailTemplate, "online_access_confirmed");

    // Verify existing password hash was untouched
    const [ukUserAfter] = await sql`SELECT password_hash FROM public.users WHERE id = ${Number(ukUser.id)}`;
    assert.equal(String(ukUserAfter.password_hash), "existing_salt:existing_hash");

    // 4. Verify admin filtering by currency, country, email, and date range
    const filterUsd = await invoke(
      "GET",
      `/api/v1/admin/bank-transfers?currency=USD&country=US&email=${encodeURIComponent(newCustomerEmail)}&startDate=2026-12-01&endDate=2026-12-31`,
      { admin: financeAdmin },
    );
    assert.equal(filterUsd.status, 200);
    const usdItems = filterUsd.json.items as Array<{ currency: string; paymentCountry: string; customerEmail: string }>;
    assert.equal(usdItems.length, 1);
    assert.equal(usdItems[0].currency, "USD");
    assert.equal(usdItems[0].paymentCountry, "US");
    assert.equal(usdItems[0].customerEmail, newCustomerEmail);
  });

  test("15. Email delivery failure during manual activation commits payment and subscription atomically without duplicates", async () => {
    const emailFailAddr = "email-failure-resilient@example.com";
    const idempKey = "manual-email-fail-001";

    const result = await manualVerifyAndActivateOnlineAccess(sql, testConfig, {
      admin: financeAdmin,
      customerEmail: emailFailAddr,
      customerName: "Resilient Reader",
      paymentCountry: "NG",
      currency: "NGN",
      amountMinor: 350000,
      transactionReference: "WA-NIP-EMAIL-FAIL-001",
      paymentDate: "2026-12-10",
      idempotencyKey: idempKey,
      emailSenderOverride: async () => {
        throw new Error("Simulated Resend 503 upstream outage");
      },
    });

    assert.equal(result.replayed, false);
    assert.equal(result.accountCreated, true);
    assert.equal(result.emailStatus, "failed");
    assert.match(String(result.emailError || ""), /Simulated Resend 503/);

    // Payment & 12-month entitlement MUST be committed cleanly despite email outage
    const [ent] = await sql`
      SELECT status, starts_at, expires_at FROM public.digital_entitlements WHERE user_id = ${result.user.id}
    `;
    assert.ok(ent, "Entitlement must remain committed when email delivery fails");

    const paymentsCount = await sql`
      SELECT COUNT(*)::int AS c FROM public.bank_transfer_payments WHERE user_id = ${result.user.id}
    `;
    assert.equal(Number(paymentsCount[0].c), 1);

    // Retrying with same idempotencyKey MUST replay without creating duplicate payment or extending subscription!
    const retry = await manualVerifyAndActivateOnlineAccess(sql, testConfig, {
      admin: financeAdmin,
      customerEmail: emailFailAddr,
      paymentCountry: "NG",
      currency: "NGN",
      amountMinor: 350000,
      transactionReference: "WA-NIP-EMAIL-FAIL-001",
      paymentDate: "2026-12-10",
      idempotencyKey: idempKey,
    });
    assert.equal(retry.replayed, true);
    const paymentsAfterRetry = await sql`
      SELECT COUNT(*)::int AS c FROM public.bank_transfer_payments WHERE user_id = ${result.user.id}
    `;
    assert.equal(Number(paymentsAfterRetry[0].c), 1, "Idempotent retry must never create duplicate payments");
  });

  test("16. Guest Online Access payment requests (NG/US/GB), idempotency, status isolation, one-tap verify & duplicate/concurrent approval protection", async () => {
    // Ensure US & GB domiciliary accounts & pricing are configured
    const cfgRes = await invoke("PUT", "/api/v1/admin/payment-settings", {
      admin: ownerAdmin,
      body: {
        digitalEditionPriceKobo: 350000,
        digitalPriceUsdCents: 500,
        digitalPriceGbpPence: 400,
        digitalAccessDurationMonths: 12,
        whatsappSupportNumber: "+2349055002143",
        whatsappSupportDisplay: "0905 500 2143",
        bankTransferEnabled: true,
      },
    });
    assert.equal(cfgRes.status, 200, JSON.stringify(cfgRes.json));
    await sql`
      UPDATE public.bank_accounts SET enabled = true WHERE id IN (${ngnAccountId}, ${usdAccountId})
    `;

    // 1. Guest submits NG payment request with idempotencyKey (>= 16 chars)
    const guestEmail = "pg-guest-phase1@example.com";
    const req1 = await invoke("POST", "/api/v1/online-access/payment-requests", {
      body: { email: guestEmail, country: "NG", idempotencyKey: "pg-idem-guest-00001" },
    });
    assert.equal(req1.status, 200, JSON.stringify(req1.json));
    assert.equal(req1.json.status, "awaiting_verification");
    assert.equal(req1.json.currency, "NGN");
    assert.equal(req1.json.expectedAmountMinor, 350000);
    assert.ok(String(req1.json.paymentReference).startsWith("BLT-"));
    assert.ok(String(req1.json.whatsappUrl).startsWith("https://wa.me/"));
    assert.ok(String(req1.json.whatsappMessage).includes(guestEmail));
    assert.ok(String(req1.json.whatsappMessage).includes(String(req1.json.paymentReference)));

    // Repeated submission with same idempotencyKey reuses existing request without creating duplicates
    const reqDup = await invoke("POST", "/api/v1/online-access/payment-requests", {
      body: { email: guestEmail, country: "NG", idempotencyKey: "pg-idem-guest-00001" },
    });
    assert.equal(reqDup.status, 200);
    assert.equal(reqDup.json.reused, true);
    assert.equal(reqDup.json.paymentReference, req1.json.paymentReference);
    const activeStatusToken = String(reqDup.json.statusToken);
    assert.ok(activeStatusToken.length >= 16);

    // 2. Status lookup enforces secret statusToken (unverified email-only returns 403; wrong token returns 404)
    const statusValid = await invoke("POST", "/api/v1/online-access/payment-requests/status", {
      body: {
        paymentReference: String(req1.json.paymentReference),
        statusToken: activeStatusToken,
      },
    });
    assert.equal(statusValid.status, 200);
    assert.equal(statusValid.json.status, "awaiting_verification");

    const statusUnverified = await invoke("POST", "/api/v1/online-access/payment-requests/status", {
      body: { paymentReference: String(req1.json.paymentReference) },
    });
    assert.equal(statusUnverified.status, 403);

    const statusWrong = await invoke("POST", "/api/v1/online-access/payment-requests/status", {
      body: {
        paymentReference: String(req1.json.paymentReference),
        statusToken: "invalid-token-00000000000000",
      },
    });
    assert.equal(statusWrong.status, 404);

    // 3. Admin verifies guest payment -> concurrently invoked twice; must NOT duplicate account, payment, or entitlement
    const paymentId = Number(req1.json.paymentId);
    const [v1, v2] = await Promise.all([
      invoke("POST", `/api/v1/admin/bank-transfers/${paymentId}/verify`, {
        admin: financeAdmin,
        body: {
          fundsReceivedConfirmed: true,
          receivingBankAccountId: ngnAccountId,
          confirmedBankTxRef: "PG-GUEST-TX-001",
          verifiedAmountKobo: 350000,
          verifiedCurrency: "NGN",
        },
      }),
      invoke("POST", `/api/v1/admin/bank-transfers/${paymentId}/verify`, {
        admin: ownerAdmin,
        body: {
          fundsReceivedConfirmed: true,
          receivingBankAccountId: ngnAccountId,
          confirmedBankTxRef: "PG-GUEST-TX-001",
          verifiedAmountKobo: 350000,
          verifiedCurrency: "NGN",
        },
      }),
    ]);
    assert.equal(v1.status, 200, JSON.stringify(v1.json));
    assert.equal(v2.status, 200, JSON.stringify(v2.json));
    assert.ok(
      Boolean(v1.json.replayed) !== Boolean(v2.json.replayed),
      "Exactly one concurrent verification should execute and the other replay idempotently",
    );

    const [createdUser] = await sql`SELECT id FROM public.users WHERE lower(email) = ${guestEmail}`;
    assert.ok(createdUser, "Guest payment verification must provision a reader account");
    const periods = await sql`
      SELECT id FROM public.digital_entitlement_periods WHERE user_id = ${Number(createdUser.id)}
    `;
    assert.equal(periods.length, 1, "Concurrent verification must create exactly one 12-month entitlement period");

    const statusVerified = await invoke("POST", "/api/v1/online-access/payment-requests/status", {
      body: {
        paymentReference: String(req1.json.paymentReference),
        statusToken: activeStatusToken,
      },
    });
    assert.equal(statusVerified.status, 200);
    assert.equal(statusVerified.json.status, "verified");
    assert.equal(statusVerified.json.statusLabel, "Payment Verified");
  });

  test("17. Optional MFA admin login, team invitation setup, RBAC enforcement & atomic ownership transfer", async () => {
    // 1. Invite a new finance manager via Owner (no plaintext password)
    const invRes = await invoke("POST", "/api/v1/admin/staff/invite", {
      admin: ownerAdmin,
      body: {
        name: "PG Invited Manager",
        email: "pg-invited-mgr@cossyteens.com",
        role: "finance_manager",
      },
    });
    assert.equal(invRes.status, 200, JSON.stringify(invRes.json));
    const inviteUrl = String(invRes.json.inviteUrl || "");
    const rawToken = new URL(inviteUrl).searchParams.get("token")!;
    assert.ok(rawToken && rawToken.length >= 24);

    const prevRes = await invoke(
      "GET",
      `/api/v1/admin/auth/invite-preview?token=${encodeURIComponent(rawToken)}`,
    );
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.json.valid, true);
    assert.equal(prevRes.json.email, "pg-invited-mgr@cossyteens.com");

    const accRes = await invoke("POST", "/api/v1/admin/auth/accept-invite", {
      body: { token: rawToken, password: "Pg-Invited-Pass-2027!" },
    });
    assert.equal(accRes.status, 200, JSON.stringify(accRes.json));
    assert.equal(accRes.json.nextStep, "dashboard");
    const invitedAdmin = accRes.json.admin as PublicAdmin;
    assert.equal(invitedAdmin.mfaEnabled, false);

    // Non-owner cannot invite staff or self-promote
    const unauthInvite = await invoke("POST", "/api/v1/admin/staff/invite", {
      admin: invitedAdmin,
      body: { name: "Blocked", email: "blocked@cossyteens.com", role: "content_editor" },
    });
    assert.equal(unauthInvite.status, 403);

    // 2. Owner initiates ownership transfer (requires explicit password) -> recipient accepts -> atomic swap
    const ownerPwdHash = await hashPassword("Pg-Owner-Transfer-2027!");
    await sql`UPDATE public.admin_users SET password_hash = ${ownerPwdHash} WHERE id = ${ownerAdmin.id}`;

    const initTransfer = await invoke("POST", "/api/v1/admin/ownership-transfer/initiate", {
      admin: ownerAdmin,
      body: {
        targetAdminId: invitedAdmin.id,
        previousOwnerNewRole: "finance_manager",
        currentPassword: "Pg-Owner-Transfer-2027!",
      },
    });
    assert.equal(initTransfer.status, 200, JSON.stringify(initTransfer.json));
    const transferId = Number((initTransfer.json.transfer as { id: number }).id);

    const acceptTransfer = await invoke(
      "POST",
      `/api/v1/admin/ownership-transfer/${transferId}/accept`,
      {
        admin: invitedAdmin,
        body: { currentPassword: "Pg-Invited-Pass-2027!" },
      },
    );
    assert.equal(acceptTransfer.status, 200, JSON.stringify(acceptTransfer.json));

    const [newOwnerRow] = await sql`SELECT role FROM public.admin_users WHERE id = ${invitedAdmin.id}`;
    const [prevOwnerRow] = await sql`SELECT role FROM public.admin_users WHERE id = ${ownerAdmin.id}`;
    assert.equal(String(newOwnerRow.role), "owner");
    assert.equal(String(prevOwnerRow.role), "finance_manager");

    // Last-owner guard: sole owner cannot remove or suspend themselves
    const selfRemove = await invoke("DELETE", `/api/v1/admin/staff/${invitedAdmin.id}`, {
      admin: { ...invitedAdmin, role: "owner", permissions: ownerAdmin.permissions },
      body: { currentPassword: "Pg-Invited-Pass-2027!" },
    });
    assert.equal(selfRemove.status, 400);
  });

  test("18. Post-deployment audit: .complete check, displayed terms reconciliation, idempotent original snapshot, privacy + email recovery & consistent eligibility/rate limits", async () => {
    // 1. Verify .complete check rejects an enabled us_domestic account missing its ABA routing number
    await sql`UPDATE public.bank_accounts SET enabled = false WHERE country = 'US'`;
    const [incompleteUs] = await sql`
      INSERT INTO public.bank_accounts (
        bank_name, account_name, account_number, currency, country, account_rail,
        routing_number, sort_code, account_type, iban, swift_bic, instructions,
        version, is_default, enabled, created_at, updated_at
      ) VALUES (
        'Test US Domestic Bank', 'Cossy Teens US', '9876543210', 'USD', 'US', 'us_domestic',
        '', '', 'US Domestic Checking', '', '', '',
        1, true, true, NOW()::text, NOW()::text
      )
      RETURNING id
    `;
    const incompleteUsReq = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.10",
      body: {
        email: "incomplete-us-check@example.com",
        country: "US",
        idempotencyKey: "pg-incomplete-us-check-0001",
      },
    });
    assert.equal(
      incompleteUsReq.status,
      400,
      "Enabled us_domestic account missing routing number MUST be rejected by .complete check",
    );
    // Clean up incomplete US account & restore valid USD account
    await sql`DELETE FROM public.bank_accounts WHERE id = ${Number(incompleteUs.id)}`;
    await sql`UPDATE public.bank_accounts SET enabled = true WHERE id = ${usdAccountId}`;

    // 2. Privacy: different callers using same email+country MUST NOT disclose existing payment reference
    const victimEmail = "pg-privacy-victim@example.com";
    const [origNgAcc] = await sql`SELECT id, account_number FROM public.bank_accounts WHERE id = ${ngnAccountId}`;
    const victimReq = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.11",
      body: {
        email: victimEmail,
        country: "NG",
        idempotencyKey: "pg-victim-attempt-key-0001",
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 350000,
      },
    });
    assert.equal(victimReq.status, 200, JSON.stringify(victimReq.json));
    const victimRef = String(victimReq.json.paymentReference);

    const attackerReq = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.12",
      body: {
        email: victimEmail,
        country: "NG",
        idempotencyKey: "pg-attacker-attempt-key-0002",
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 350000,
      },
    });
    assert.equal(attackerReq.status, 200);
    assert.equal(attackerReq.json.reused, false);
    assert.notEqual(
      attackerReq.json.paymentReference,
      victimRef,
      "Second caller with same email+country must NEVER receive the first caller's paymentReference",
    );

    // 3. Verified email recovery (capture Resend payload via mocked fetch) + wrong-code attempt persistence + lockout
    const capturedBodies: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      if (init?.body && typeof init.body === "string") {
        capturedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({ id: "re_mock_msg_1" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const emailEnabledOverride: Partial<EdgeEnvConfig> = {
      email: {
        ...testConfig.email,
        enabled: true,
        configured: true,
        provider: "resend",
        apiKey: "re_test_key_0123456789",
      },
    };
    try {
      const recReq = await invoke("POST", "/api/v1/online-access/payment-requests/recovery/request", {
        ip: "203.0.113.13",
        configOverride: emailEnabledOverride,
        body: { email: victimEmail, paymentReference: victimRef },
      });
      assert.equal(recReq.status, 200, JSON.stringify(recReq.json));
      assert.equal(recReq.json.ok, true);
      assert.equal(capturedBodies.length, 1);
      const sentText = String(capturedBodies[0].text || "");
      const codeMatch = sentText.match(/\b(\d{6})\b/);
      assert.ok(codeMatch, "Recovery email must contain 6-digit code");
      const validCode = codeMatch[1];
      const wrongCode = validCode === "000000" ? "111111" : "000000";

      // Fail once -> verify attempt_count persisted (NOT rolled back by transaction!)
      const badTry = await invoke("POST", "/api/v1/online-access/payment-requests/recovery/verify", {
        ip: "203.0.113.13",
        body: { email: victimEmail, code: wrongCode },
      });
      assert.equal(badTry.status, 400);
      const [chAfterFail] = await sql`
        SELECT attempt_count, status FROM public.guest_payment_status_recoveries
        WHERE lower(email) = ${victimEmail} ORDER BY id DESC LIMIT 1
      `;
      assert.equal(Number(chAfterFail.attempt_count), 1, "Failed verification attempt must persist");
      assert.equal(String(chAfterFail.status), "active");

      // Valid code succeeds & rotates fresh statusToken
      const goodTry = await invoke("POST", "/api/v1/online-access/payment-requests/recovery/verify", {
        ip: "203.0.113.13",
        body: { email: victimEmail, code: validCode },
      });
      assert.equal(goodTry.status, 200, JSON.stringify(goodTry.json));
      assert.equal(goodTry.json.paymentReference, victimRef);
      assert.ok(String(goodTry.json.statusToken || "").length >= 16);

      // Replaying used code fails
      const replayTry = await invoke("POST", "/api/v1/online-access/payment-requests/recovery/verify", {
        ip: "203.0.113.13",
        body: { email: victimEmail, code: validCode },
      });
      assert.equal(replayTry.status, 400);
    } finally {
      globalThis.fetch = origFetch;
    }

    // Capture authentic server-signed quotes BEFORE admin changes NG price/account
    const preChangeCfg = await invoke("GET", "/api/v1/config");
    assert.equal(preChangeCfg.status, 200);
    const preChangeCountries = (
      preChangeCfg.json.onlineAccessPayment as {
        countries: Array<{ country: string; quoteToken?: string; priceMinor: number }>;
      }
    ).countries;
    const originalNgQuote = preChangeCountries.find((c) => c.country === "NG")?.quoteToken || "";
    const originalUsQuote = preChangeCountries.find((c) => c.country === "US")?.quoteToken || "";
    assert.ok(originalNgQuote.startsWith("blq1."), "Server /config must issue signed quoteToken for NG");

    // 4. Admin replaces NG bank account AND changes price -> idempotent retry returns ORIGINAL saved snapshot,
    //    while a new customer with stale displayed details gets 409 and can safely reconcile ONLY with valid server quote!
    const [replacementNg] = await sql`
      INSERT INTO public.bank_accounts (
        bank_name, account_name, account_number, currency, country, account_rail,
        routing_number, sort_code, account_type, iban, swift_bic, instructions,
        version, is_default, enabled, created_at, updated_at
      ) VALUES (
        'Replacement PG Bank', 'Cossy Teens New', '5555666677', 'NGN', 'NG', 'ng_local',
        '', '', 'Nigerian Local Bank Account', '', '', '',
        1, true, true, NOW()::text, NOW()::text
      )
      RETURNING id
    `;
    const replacementNgId = Number(replacementNg.id);
    await sql`UPDATE public.bank_accounts SET is_default = false WHERE id = ${ngnAccountId}`;
    await sql`
      INSERT INTO public.settings (key, value)
      VALUES ('digitalEditionPriceKobo', '480000')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;

    // Idempotent retry of victimReq MUST return ORIGINAL 350000 & ORIGINAL bank account number
    const idempReplay = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.14",
      body: {
        email: victimEmail,
        country: "NG",
        idempotencyKey: "pg-victim-attempt-key-0001",
        displayedBankAccountId: replacementNgId,
        displayedAmountMinor: 480000,
      },
    });
    assert.equal(idempReplay.status, 200, JSON.stringify(idempReplay.json));
    assert.equal(idempReplay.json.reused, true);
    assert.equal(idempReplay.json.paymentReference, victimRef);
    assert.equal(idempReplay.json.expectedAmountMinor, 350000);
    assert.equal(
      (idempReplay.json.bankAccount as { accountNumber: string }).accountNumber,
      String(origNgAcc.account_number),
    );
    assert.ok(String(idempReplay.json.whatsappMessage).includes("3,500"));

    // New customer who opened page before update gets 409 PAYMENT_DETAILS_CHANGED with quoteVerified=true
    const staleEmail = "pg-stale-terms@example.com";
    const mismatch = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.15",
      body: {
        email: staleEmail,
        country: "NG",
        idempotencyKey: "pg-stale-attempt-key-0001",
        quoteToken: originalNgQuote,
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 350000,
      },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, "PAYMENT_DETAILS_CHANGED");
    assert.equal(mismatch.json.quoteVerified, true);
    assert.equal(mismatch.json.previousAccountValid, true);

    // Legitimate historical reconciliation WITH authentic server-signed quote saves original bank account & amount
    const reconciled = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.15",
      body: {
        email: staleEmail,
        country: "NG",
        idempotencyKey: "pg-stale-attempt-key-0001",
        quoteToken: originalNgQuote,
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 350000,
        confirmAlreadyTransferred: true,
      },
    });
    assert.equal(reconciled.status, 200, JSON.stringify(reconciled.json));
    assert.equal(reconciled.json.status, "awaiting_verification");
    assert.equal(reconciled.json.expectedAmountMinor, 350000);
    assert.equal(
      (reconciled.json.bankAccount as { id: number }).id,
      ngnAccountId,
    );
    const [savedReconciled] = await sql`
      SELECT customer_note FROM public.bank_transfer_payments WHERE id = ${Number(reconciled.json.paymentId)}
    `;
    assert.ok(String(savedReconciled.customer_note).includes("[VERIFIED_QUOTE_PRIOR_TERMS]"));

    // Admin overview & bank transfers queue explicitly surface the verified prior-quote discrepancy (350000 vs current 480000)
    const adminOverviewPrior = await invoke("GET", "/api/v1/admin/overview", { admin: ownerAdmin });
    assert.equal(adminOverviewPrior.status, 200, JSON.stringify(adminOverviewPrior.json));
    const priorPending = (
      adminOverviewPrior.json.pendingPayments as Array<{
        id: number;
        amountDiscrepancy?: { hasDiscrepancy: boolean; kind: string } | null;
      }>
    ).find((p) => p.id === Number(reconciled.json.paymentId));
    assert.ok(priorPending);
    assert.equal(priorPending.amountDiscrepancy?.hasDiscrepancy, true);
    assert.equal(priorPending.amountDiscrepancy?.kind, "verified_prior_quote");

    // SECURITY REGRESSION 1: Arbitrary underpayment without server-signed quote (e.g., 100 kobo = ₦1)
    // MUST route to 'manual_reconciliation', store authoritative current price (480000), and BLOCK normal activation
    const underpayNoQuote = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.21",
      body: {
        email: "pg-attacker-underpay@example.com",
        country: "NG",
        idempotencyKey: "pg-attacker-underpay-key-001",
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 100,
        confirmAlreadyTransferred: true,
      },
    });
    assert.equal(underpayNoQuote.status, 200, JSON.stringify(underpayNoQuote.json));
    assert.equal(underpayNoQuote.json.status, "manual_reconciliation");
    assert.equal(underpayNoQuote.json.requiresManualReconciliation, true);
    assert.equal(
      underpayNoQuote.json.expectedAmountMinor,
      480000,
      "Untrusted client amount (100) MUST NEVER become expected_amount_kobo",
    );
    assert.equal(
      (underpayNoQuote.json.bankAccount as { id: number }).id,
      replacementNgId,
      "Untrusted client bankAccountId MUST NEVER override authoritative active bank account",
    );
    const manualRecId = Number(underpayNoQuote.json.paymentId);

    // Admin overview & finance queue explicitly flag unverified discrepancy
    const adminOverviewManual = await invoke("GET", "/api/v1/admin/overview", { admin: ownerAdmin });
    assert.equal(adminOverviewManual.status, 200, JSON.stringify(adminOverviewManual.json));
    const manualRecRow = (
      adminOverviewManual.json.pendingPayments as Array<{
        id: number;
        status: string;
        expectedAmountKobo: number;
        submittedAmountKobo: number | null;
        amountDiscrepancy?: { hasDiscrepancy: boolean; kind: string } | null;
      }>
    ).find((p) => p.id === manualRecId);
    assert.ok(manualRecRow);
    assert.equal(manualRecRow.status, "manual_reconciliation");
    assert.equal(manualRecRow.expectedAmountKobo, 480000);
    assert.equal(manualRecRow.submittedAmountKobo, 100);
    assert.equal(manualRecRow.amountDiscrepancy?.hasDiscrepancy, true);
    assert.equal(manualRecRow.amountDiscrepancy?.kind, "unverified_manual_reconciliation");

    const financeQueue = await invoke("GET", "/api/v1/admin/bank-transfers", { admin: financeAdmin });
    assert.equal(financeQueue.status, 200, JSON.stringify(financeQueue.json));
    assert.ok(Number((financeQueue.json.counts as { manualReconciliation: number }).manualReconciliation) >= 1);

    // Normal access activation MUST be strictly blocked (409 MANUAL_RECONCILIATION_REQUIRED)
    const blockedVerify = await invoke("POST", `/api/v1/admin/bank-transfers/${manualRecId}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: replacementNgId,
        verifiedAmountKobo: 480000,
        verifiedCurrency: "NGN",
        confirmedBankTxRef: "PG-ATK-BLOCKED-001",
      },
    });
    assert.equal(blockedVerify.status, 409);
    assert.equal(blockedVerify.json.code, "MANUAL_RECONCILIATION_REQUIRED");

    // State-laundering guard: under_verification rejected (409); request_clarification keeps manual_reconciliation
    const moveUnderVer = await invoke("POST", `/api/v1/admin/bank-transfers/${manualRecId}/review`, {
      admin: financeAdmin,
      body: { action: "under_verification", message: "Attempt state bypass" },
    });
    assert.equal(moveUnderVer.status, 409);

    const clarifyManual = await invoke("POST", `/api/v1/admin/bank-transfers/${manualRecId}/review`, {
      admin: financeAdmin,
      body: { action: "request_clarification", message: "Send full proof on WhatsApp" },
    });
    assert.equal(clarifyManual.status, 200);
    assert.equal((clarifyManual.json.payment as { status: string }).status, "manual_reconciliation");

    const blockedVerify2 = await invoke("POST", `/api/v1/admin/bank-transfers/${manualRecId}/verify`, {
      admin: financeAdmin,
      body: {
        fundsReceivedConfirmed: true,
        receivingBankAccountId: replacementNgId,
        verifiedAmountKobo: 480000,
        verifiedCurrency: "NGN",
        confirmedBankTxRef: "PG-ATK-BLOCKED-002",
      },
    });
    assert.equal(blockedVerify2.status, 409);

    // SECURITY REGRESSION 2: Tampered quote token -> manual_reconciliation
    const [pgPfx, pgPay, pgSig] = originalNgQuote.split(".");
    const tamperedObj = JSON.parse(Buffer.from(pgPay, "base64url").toString("utf8")) as Record<string, unknown>;
    tamperedObj.amountMinor = 100;
    const tamperedPgQuote = `${pgPfx}.${Buffer.from(JSON.stringify(tamperedObj), "utf8").toString("base64url")}.${pgSig}`;
    const tamperedPgRes = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.22",
      body: {
        email: "pg-attacker-tampered@example.com",
        country: "NG",
        idempotencyKey: "pg-attacker-tampered-key-001",
        quoteToken: tamperedPgQuote,
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 100,
        confirmAlreadyTransferred: true,
      },
    });
    assert.equal(tamperedPgRes.status, 200);
    assert.equal(tamperedPgRes.json.status, "manual_reconciliation");
    assert.equal(tamperedPgRes.json.expectedAmountMinor, 480000);

    // SECURITY REGRESSION 3: Expired server-signed quote -> manual_reconciliation
    const expiredQuote = signOnlineAccessPaymentQuote(testConfig, {
      country: "NG",
      currency: "NGN",
      bankAccountId: ngnAccountId,
      amountMinor: 350000,
      nowMs: Date.now() - 48 * 3600 * 1000,
      ttlSeconds: 3600,
    }).quoteToken;
    const expiredRes = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.23",
      body: {
        email: "pg-attacker-expired@example.com",
        country: "NG",
        idempotencyKey: "pg-attacker-expired-key-001",
        quoteToken: expiredQuote,
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 350000,
        confirmAlreadyTransferred: true,
      },
    });
    assert.equal(expiredRes.status, 200);
    assert.equal(expiredRes.json.status, "manual_reconciliation");
    assert.equal(expiredRes.json.expectedAmountMinor, 480000);

    // SECURITY REGRESSION 4: Client-manipulated displayedAmountMinor contradicting authentic quote -> manual_reconciliation
    const contradictRes = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.24",
      body: {
        email: "pg-attacker-contradict@example.com",
        country: "NG",
        idempotencyKey: "pg-attacker-contradict-key-001",
        quoteToken: originalNgQuote,
        displayedBankAccountId: ngnAccountId,
        displayedAmountMinor: 100,
        confirmAlreadyTransferred: true,
      },
    });
    assert.equal(contradictRes.status, 200);
    assert.equal(contradictRes.json.status, "manual_reconciliation");
    assert.equal(contradictRes.json.expectedAmountMinor, 480000);

    // SECURITY REGRESSION 5: Cross-country quote replay (US $5 quote replayed on NG) -> manual_reconciliation
    if (originalUsQuote) {
      const crossRes = await invoke("POST", "/api/v1/online-access/payment-requests", {
        ip: "203.0.113.25",
        body: {
          email: "pg-attacker-crosscountry@example.com",
          country: "NG",
          idempotencyKey: "pg-attacker-crosscountry-001",
          quoteToken: originalUsQuote,
          displayedAmountMinor: 500,
          confirmAlreadyTransferred: true,
        },
      });
      assert.equal(crossRes.status, 200);
      assert.equal(crossRes.json.status, "manual_reconciliation");
      assert.equal(crossRes.json.expectedAmountMinor, 480000);
    }

    // Restore original NG bank account & price (disable replacement instead of deleting while referenced by audit rows)
    await sql`UPDATE public.bank_accounts SET enabled = false, is_default = false WHERE id = ${replacementNgId}`;
    await sql`UPDATE public.bank_accounts SET is_default = true WHERE id = ${ngnAccountId}`;
    await sql`
      INSERT INTO public.settings (key, value)
      VALUES ('digitalEditionPriceKobo', '350000')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;

    // 5. Consistent eligibility (pilot mode), availability restriction, and rate limits
    const pilotCfg = await invoke("GET", "/api/v1/config", {
      configOverride: {
        bankTransferPilotMode: true,
        bankTransferAllowedEmails: new Set(["pilot-only@example.com"]),
      },
    });
    assert.equal((pilotCfg.json.onlineAccessPayment as { enabled: boolean }).enabled, false);

    const pilotBlocked = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.16",
      configOverride: {
        bankTransferPilotMode: true,
        bankTransferAllowedEmails: new Set(["pilot-only@example.com"]),
      },
      body: {
        email: "ordinary-user@example.com",
        country: "NG",
        idempotencyKey: "pg-pilot-blocked-attempt-0001",
      },
    });
    assert.equal(pilotBlocked.status, 403);

    // Availability restriction
    await sql`
      INSERT INTO public.settings (key, value)
      VALUES ('digitalEditionAvailability', 'unavailable')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;
    const unavailableBlocked = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.17",
      body: {
        email: "pg-unavailable@example.com",
        country: "NG",
        idempotencyKey: "pg-unavailable-attempt-0001",
      },
    });
    assert.equal(unavailableBlocked.status, 400);
    await sql`
      INSERT INTO public.settings (key, value)
      VALUES ('digitalEditionAvailability', 'available')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;

    // Abuse rate limits (8 requests/hr per email -> 9th returns 429)
    const spamEmail = "pg-rate-limit-spam@example.com";
    for (let i = 1; i <= 8; i++) {
      const r = await invoke("POST", "/api/v1/online-access/payment-requests", {
        ip: `203.0.113.${50 + i}`,
        body: {
          email: spamEmail,
          country: "NG",
          idempotencyKey: `pg-spam-rate-limit-key-000${i}`,
        },
      });
      assert.equal(r.status, 200, `Attempt ${i} should succeed`);
    }
    const ninth = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.99",
      body: {
        email: spamEmail,
        country: "NG",
        idempotencyKey: "pg-spam-rate-limit-key-0009",
      },
    });
    assert.equal(ninth.status, 429);
  });

  test("19. Durable PostgreSQL admin push queue: NG/US/UK fan-out >25 devices, unique tags, dedupe, 410 expiry, 503 retry, and test push", async () => {
    const nowIso = new Date().toISOString();
    await sql`DELETE FROM public.admin_push_jobs`;
    await sql`DELETE FROM public.admin_push_subscriptions`;

    // Create a content_editor admin (ineligible for payment pushes) and a suspended finance_manager (ineligible)
    const [editorRow] = await sql`
      INSERT INTO public.admin_users (name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
      VALUES ('PG Push Editor', 'pg-push-editor@example.com', ${await hashPassword("EditorPgPass2027!")}, 'content_editor', 'active', false, ${nowIso}, ${nowIso})
      RETURNING id
    `;
    const [suspRow] = await sql`
      INSERT INTO public.admin_users (name, email, password_hash, role, status, mfa_enabled, created_at, updated_at)
      VALUES ('PG Suspended Fin', 'pg-push-susp@example.com', ${await hashPassword("SuspPgPass2027!")}, 'finance_manager', 'suspended', false, ${nowIso}, ${nowIso})
      RETURNING id
    `;

    // Register 30 active subscriptions across ownerAdmin (18) + financeAdmin (12) -> proves >25-device pagination!
    const epBase = "https://fcm.googleapis.com/fcm/send/pg-push-test";
    for (let i = 1; i <= 18; i++) {
      await sql`
        INSERT INTO public.admin_push_subscriptions (
          admin_id, endpoint, p256dh_key, auth_key, device_label,
          payment_alerts_enabled, sound_enabled, vibration_enabled, status, created_at, updated_at
        ) VALUES (
          ${ownerAdmin.id}, ${`${epBase}-owner-${i}`},
          ${`BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Ng${String(i).padStart(2, "0")}`},
          ${`pg-auth-own-${String(i).padStart(2, "0")}`},
          ${`Owner Device ${i}`}, true, ${i % 2 === 1}, ${i % 3 !== 0}, 'active', ${nowIso}, ${nowIso}
        )
      `;
    }
    for (let i = 1; i <= 12; i++) {
      await sql`
        INSERT INTO public.admin_push_subscriptions (
          admin_id, endpoint, p256dh_key, auth_key, device_label,
          payment_alerts_enabled, sound_enabled, vibration_enabled, status, created_at, updated_at
        ) VALUES (
          ${financeAdmin.id}, ${`${epBase}-fin-${i}`},
          ${`BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Fn${String(i).padStart(2, "0")}`},
          ${`pg-auth-fin-${String(i).padStart(2, "0")}`},
          ${`Finance Device ${i}`}, true, true, true, 'active', ${nowIso}, ${nowIso}
        )
      `;
    }
    // Add ineligible subscriptions (content_editor + suspended finance_manager)
    const editorEp = `${epBase}-editor-1`;
    const suspEp = `${epBase}-susp-1`;
    await sql`
      INSERT INTO public.admin_push_subscriptions (
        admin_id, endpoint, p256dh_key, auth_key, device_label,
        payment_alerts_enabled, sound_enabled, vibration_enabled, status, created_at, updated_at
      ) VALUES
        (${Number(editorRow.id)}, ${editorEp}, 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Ed01', 'pg-auth-ed-01', 'Editor Device', true, true, true, 'active', ${nowIso}, ${nowIso}),
        (${Number(suspRow.id)}, ${suspEp}, 'BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Su01', 'pg-auth-su-01', 'Suspended Device', true, true, true, 'active', ${nowIso}, ${nowIso})
    `;

    // Ensure US and GB bank accounts & prices exist so all 3 countries are tested
    await sql`
      INSERT INTO public.settings (key, value) VALUES
        ('digitalEditionPriceKobo', '350000'),
        ('digitalPriceUsdCents', '500'),
        ('digitalPriceGbpPence', '400')
      ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
    `;
    await sql`
      INSERT INTO public.bank_accounts (
        country, currency, account_rail, bank_name, account_name, account_number,
        enabled, is_default, created_at, updated_at
      )
      SELECT 'US', 'USD', 'domiciliary', 'Access Bank', 'Cossy Teens Consult', '2002256283', true, true, ${nowIso}, ${nowIso}
      WHERE NOT EXISTS (SELECT 1 FROM public.bank_accounts WHERE country = 'US' AND enabled = true)
    `;
    await sql`
      INSERT INTO public.bank_accounts (
        country, currency, account_rail, bank_name, account_name, account_number,
        enabled, is_default, created_at, updated_at
      )
      SELECT 'GB', 'GBP', 'domiciliary', 'Access Bank', 'Cossy Teens Consult', '2002391667', true, true, ${nowIso}, ${nowIso}
      WHERE NOT EXISTS (SELECT 1 FROM public.bank_accounts WHERE country = 'GB' AND enabled = true)
    `;

    // 1. Submit NG, US, and UK payment requests via real HTTP router
    const ngBuyerEmail = "pg-ng-push-buyer@example.com";
    const ngReq = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.101",
      body: { email: ngBuyerEmail, country: "NG", idempotencyKey: "pg-push-ng-idem-0001" },
    });
    assert.equal(ngReq.status, 200, `Expected 200 for NG push request, got ${ngReq.status}: ${JSON.stringify(ngReq.json)}`);
    const ngPaymentId = Number(ngReq.json.paymentId);
    const ngPaymentRef = String(ngReq.json.paymentReference);
    assert.equal(ngReq.json.status, "awaiting_verification");

    // Verify durable jobs AND admin_push_enqueued_at were committed transactionally with payment creation
    const [ngPaymentMarker] = await sql`
      SELECT admin_push_enqueued_at FROM public.bank_transfer_payments WHERE id = ${ngPaymentId}
    `;
    assert.ok(ngPaymentMarker?.admin_push_enqueued_at, "Payment creation must transactionally set admin_push_enqueued_at");
    const ngJobs = await sql`
      SELECT * FROM public.admin_push_jobs WHERE payment_id = ${ngPaymentId}
    `;
    assert.equal(ngJobs.length, 30, "All 30 eligible owner+finance subscriptions (>25 cap) must have durable push jobs");
    assert.ok(
      ngJobs.every((j) => Number(j.admin_id) !== Number(editorRow.id) && Number(j.admin_id) !== Number(suspRow.id)),
      "Ineligible roles/suspended admins must never receive jobs",
    );

    // 2. Deduplication: calling enqueue again for same paymentId creates 0 new jobs
    const dupEnq = await enqueueAdminPaymentRequestPushJobs(sql, {
      paymentId: ngPaymentId,
      paymentReference: ngPaymentRef,
      country: "NG",
      currency: "NGN",
    });
    assert.equal(dupEnq.enqueued, 0);
    assert.equal(dupEnq.skippedDuplicates, 30);

    // 3. Deliver with simulated 410 expiry on fin-11 and transient 503 on fin-12
    const expiredEp = `${epBase}-fin-11`;
    const flakyEp = `${epBase}-fin-12`;
    let failFlaky = true;
    const deliveredPayloads: Array<{ endpoint: string; payload: Record<string, unknown> }> = [];
    const mockSender: AdminPushSendFn = async (sub, payloadStr) => {
      if (sub.endpoint === expiredEp) {
        const e = new Error("Subscription gone") as Error & { statusCode: number };
        e.statusCode = 410;
        throw e;
      }
      if (sub.endpoint === flakyEp && failFlaky) {
        const e = new Error("Gateway timeout") as Error & { statusCode: number };
        e.statusCode = 503;
        throw e;
      }
      deliveredPayloads.push({
        endpoint: sub.endpoint,
        payload: JSON.parse(payloadStr) as Record<string, unknown>,
      });
      return { statusCode: 201 };
    };

    const batch1 = await processAdminPushQueueBatch(sql, testConfig, {
      paymentId: ngPaymentId,
      limit: 12, // Small batch limit intentionally forces multi-batch pagination across 30 jobs!
      maxBatches: 10,
      sendFn: mockSender,
    });
    assert.equal(batch1.sent, 28, "28 healthy devices across 3 paginated batches must succeed");
    assert.equal(batch1.expired, 1, "410 device must be marked expired");
    assert.equal(batch1.retried, 1, "503 device must be scheduled for retry");
    assert.equal(batch1.failed, 0);

    // Verify lock-screen PII protection & unique tag + deep-link actionUrl
    for (const d of deliveredPayloads) {
      assert.ok(!String(d.payload.title).includes(ngBuyerEmail));
      assert.ok(!String(d.payload.body).includes(ngBuyerEmail));
      assert.equal(d.payload.tag, `admin-payment-${ngPaymentId}`);
      assert.equal(d.payload.actionUrl, `/payments?ref=${encodeURIComponent(ngPaymentRef)}`);
    }

    // Verify 410 subscription marked expired in DB
    const [expSub] = await sql`
      SELECT status FROM public.admin_push_subscriptions WHERE endpoint = ${expiredEp}
    `;
    assert.equal(String(expSub.status), "expired");

    // 4. Advance next_attempt_at on retried 503 job, clear transient failure, and verify automatic retry succeeds
    failFlaky = false;
    await sql`
      UPDATE public.admin_push_jobs
      SET next_attempt_at = ${new Date(Date.now() - 5000).toISOString()}
      WHERE payment_id = ${ngPaymentId} AND status = 'pending'
    `;
    const retryBatch = await processAdminPushQueueBatch(sql, testConfig, {
      paymentId: ngPaymentId,
      sendFn: mockSender,
    });
    assert.equal(retryBatch.sent, 1, "Retried 503 job must deliver once transient failure clears");

    // 5. Consecutive US and UK requests produce distinct unique tags (no overwrite)
    const usReq = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.102",
      body: { email: "pg-us-push-buyer@example.com", country: "US", idempotencyKey: "pg-push-us-idem-0001" },
    });
    const gbReq = await invoke("POST", "/api/v1/online-access/payment-requests", {
      ip: "203.0.113.103",
      body: { email: "pg-gb-push-buyer@example.com", country: "GB", idempotencyKey: "pg-push-gb-idem-0001" },
    });
    assert.equal(usReq.status, 200, `Expected 200 for US push request, got ${usReq.status}: ${JSON.stringify(usReq.json)}`);
    assert.equal(gbReq.status, 200, `Expected 200 for GB push request, got ${gbReq.status}: ${JSON.stringify(gbReq.json)}`);
    const usPaymentId = Number(usReq.json.paymentId);
    const gbPaymentId = Number(gbReq.json.paymentId);
    const [usJob] = await sql`SELECT tag, body, action_url FROM public.admin_push_jobs WHERE payment_id = ${usPaymentId} LIMIT 1`;
    const [gbJob] = await sql`SELECT tag, body, action_url FROM public.admin_push_jobs WHERE payment_id = ${gbPaymentId} LIMIT 1`;
    assert.equal(String(usJob.tag), `admin-payment-${usPaymentId}`);
    assert.equal(String(gbJob.tag), `admin-payment-${gbPaymentId}`);
    assert.notEqual(String(usJob.tag), String(gbJob.tag));
    assert.ok(String(usJob.body).includes("United States (USD)"));
    assert.ok(String(gbJob.body).includes("United Kingdom (GBP)"));
    assert.ok(!String(usJob.body).includes("pg-us-push-buyer"));
    assert.ok(!String(gbJob.body).includes("pg-gb-push-buyer"));

    // 6. Test preference update (PATCH /admin/me/push-preferences) & Test Notification delivery
    const ownerEp1 = `${epBase}-owner-1`;
    const prefRes = await invoke("PATCH", "/api/v1/admin/me/push-preferences", {
      admin: ownerAdmin,
      body: { endpoint: ownerEp1, soundEnabled: false, vibrationEnabled: false },
    });
    assert.equal(prefRes.status, 200);

    const devRes = await invoke("GET", "/api/v1/admin/me/push-devices", { admin: ownerAdmin });
    assert.equal(devRes.status, 200);
    const matchedDev = (devRes.json.devices as Array<{ endpoint: string; soundEnabled: boolean; vibrationEnabled: boolean }>).find(
      (d) => d.endpoint === ownerEp1,
    );
    assert.ok(matchedDev);
    assert.equal(matchedDev.soundEnabled, false);
    assert.equal(matchedDev.vibrationEnabled, false);

    const beforeTestCount = deliveredPayloads.length;
    const testRes = await sendAdminTestPushNotification(sql, testConfig, ownerAdmin, {
      endpoint: ownerEp1,
      sendFn: mockSender,
    });
    assert.equal(testRes.ok, true);
    assert.equal(testRes.sent, 1);
    assert.equal(deliveredPayloads.length, beforeTestCount + 1);
    const lastTest = deliveredPayloads[deliveredPayloads.length - 1];
    assert.equal(lastTest.endpoint, ownerEp1);
    assert.equal(lastTest.payload.silent, true);
    assert.deepEqual(lastTest.payload.vibrate, []);
    assert.equal(lastTest.payload.actionUrl, "/activity");

    // 6b. Verify sound OFF + vibration ON never emits vibrate with silent: true
    await invoke("PATCH", "/api/v1/admin/me/push-preferences", {
      admin: ownerAdmin,
      body: { endpoint: ownerEp1, soundEnabled: false, vibrationEnabled: true },
    });
    const silentVibTest = await sendAdminTestPushNotification(sql, testConfig, ownerAdmin, {
      endpoint: ownerEp1,
      sendFn: mockSender,
    });
    assert.equal(silentVibTest.ok, true);
    const silentVibPayload = deliveredPayloads[deliveredPayloads.length - 1];
    assert.equal(silentVibPayload.payload.silent, true);
    assert.deepEqual(
      silentVibPayload.payload.vibrate,
      [],
      "Silent push payload must never specify a vibration pattern",
    );

    // 7. Safe missed-event recovery without duplicates (including partial pre-existing job + old historical ignore)
    const missedRef = "BLT-DIG-20261220-PGMISS1";
    const [missedRow] = await sql`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, payment_country, payment_channel,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, submitted_amount_kobo, status,
        submitted_at, submission_count, admin_push_enqueued_at, created_at, updated_at
      ) VALUES (
        ${missedRef}, 'digital_edition', 'NG', 'online_access_guest',
        ${ngnAccountId}, 'PG Missed Buyer', 'pg-missed-recovery@example.com',
        350000, 'NGN', 350000, 'submitted',
        ${nowIso}, 1, NULL, ${nowIso}, ${nowIso}
      ) RETURNING id
    `;
    const missedId = Number(missedRow.id);
    // Insert an old (>48h) unprocessed payment that MUST be ignored by 24h recovery window
    const oldIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    const [oldRow] = await sql`
      INSERT INTO public.bank_transfer_payments (
        payment_reference, order_kind, payment_country, payment_channel,
        bank_account_id, customer_name, customer_email,
        expected_amount_kobo, currency, submitted_amount_kobo, status,
        submitted_at, submission_count, admin_push_enqueued_at, created_at, updated_at
      ) VALUES (
        'BLT-DIG-20261218-PGOLD01', 'digital_edition', 'NG', 'online_access_guest',
        ${ngnAccountId}, 'PG Old Buyer', 'pg-old-ignored@example.com',
        350000, 'NGN', 350000, 'submitted',
        ${oldIso}, 1, NULL, ${oldIso}, ${oldIso}
      ) RETURNING id
    `;
    // Pre-insert 1 partial job for missedId to verify recovery deduplicates cleanly
    const [ownerSub1] = await sql`
      SELECT id FROM public.admin_push_subscriptions WHERE endpoint = ${ownerEp1} LIMIT 1
    `;
    await sql`
      INSERT INTO public.admin_push_jobs (
        dedupe_key, event_type, payment_id, payment_reference,
        admin_id, subscription_id, title, body, action_url, tag,
        sound_enabled, vibration_enabled, status, attempts, max_attempts,
        next_attempt_at, created_at, updated_at
      ) VALUES (
        ${`payment_request:${missedId}:sub:${Number(ownerSub1.id)}`}, 'payment_request', ${missedId}, ${missedRef},
        ${ownerAdmin.id}, ${Number(ownerSub1.id)}, 'New Payment Awaiting Verification',
        'A Nigeria (NGN) Online Access bank transfer request is awaiting verification.',
        ${`/payments?ref=${encodeURIComponent(missedRef)}`}, ${`admin-payment-${missedId}`},
        true, true, 'pending', 0, 5, ${nowIso}, ${nowIso}, ${nowIso}
      )
    `;

    const rec1 = await recoverMissedAdminPaymentPushJobs(sql);
    assert.equal(rec1.recoveredPayments, 1, "Only recent (<24h) missed payment must be recovered");
    assert.equal(rec1.skippedDuplicates, 1, "Pre-existing job must be deduplicated cleanly");
    assert.equal(rec1.enqueuedJobs, 28, "29 remaining active eligible subs - 1 pre-existing = 28");

    const [oldJobs] = await sql`
      SELECT count(*)::int AS n FROM public.admin_push_jobs WHERE payment_id = ${Number(oldRow.id)}
    `;
    assert.equal(Number(oldJobs.n), 0, "Old >24h historical payments must not be spammed by recovery");

    const [recoveredNotif] = await sql`
      SELECT id FROM public.admin_notifications
      WHERE entity_type = 'bank_transfer_payment' AND entity_id = ${String(missedId)}
      LIMIT 1
    `;
    assert.ok(recoveredNotif, "Missed recovery must ensure admin_notifications row exists");

    // Re-running recovery must be a safe no-op
    const rec2 = await recoverMissedAdminPaymentPushJobs(sql);
    assert.equal(rec2.recoveredPayments, 0);
    assert.equal(rec2.enqueuedJobs, 0);

    // Clean up test push rows
    await sql`DELETE FROM public.admin_push_jobs`;
    await sql`DELETE FROM public.admin_push_subscriptions`;
  });

}
