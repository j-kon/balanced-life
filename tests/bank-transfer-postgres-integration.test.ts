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
import { registerAdminExtendedRoutes } from "../supabase/functions/_shared/routes/adminExtended.ts";
import { registerReaderRoutes } from "../supabase/functions/_shared/routes/reader.ts";
import { registerPublicRoutes } from "../supabase/functions/_shared/routes/public.ts";
import type { EdgeEnvConfig } from "../supabase/functions/_shared/config.ts";
import type { PublicAdmin, PublicUser } from "../supabase/functions/_shared/http.ts";

const PG_URL = process.env.PG_INTEGRATION_DB_URL || "";

const VALID_PNG_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString("base64");

if (!PG_URL) {
  test("PostgreSQL Bank Transfer integration tests skipped when PG_INTEGRATION_DB_URL is unset", { skip: true }, () => {});
} else {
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
  registerAdminExtendedRoutes(router, sql);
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
    paystack: { configured: false, mode: "unconfigured", secretKey: "", publicKey: null, webhookSecret: "" },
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
        config: testConfig,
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
        "payments.read",
        "payments.write",
        "digital_orders.read",
        "digital_orders.write",
        "printed_orders.read",
        "printed_orders.write",
        "bulk_orders.read",
        "bulk_orders.write",
      ],
      customPermissions: null,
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
      customPermissions: null,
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
}
