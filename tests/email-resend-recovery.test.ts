import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import type { EdgeEnvConfig } from "../supabase/functions/_shared/config.ts";
import {
  EMAIL_TEMPLATE_CATALOG,
  renderEmailTemplate,
  requestPasswordResetCode,
  sendViaProvider,
  verifyResendWebhookRequest,
  createUnsubscribeToken,
  verifyUnsubscribeToken,
  type EmailTemplateId,
} from "../supabase/functions/_shared/email.ts";
import {
  evaluateScheduledEmailReminders,
  neutralizeHistoricalPendingEmails,
  runEmailWorkerBatch,
} from "../supabase/functions/_shared/workers.ts";

function makeConfig(overrides: Partial<EdgeEnvConfig["email"]> = {}, isProduction = true): EdgeEnvConfig {
  return {
    environment: isProduction ? "production" : "development",
    isProduction,
    appOrigin: "https://balanced-life-reader.pages.dev",
    adminOrigin: "https://balanced-life-admin.pages.dev",
    allowedReaderOrigins: new Set(["https://balanced-life-reader.pages.dev"]),
    allowedAdminOrigins: new Set(["https://balanced-life-admin.pages.dev"]),
    supabaseUrl: "https://test.supabase.co",
    supabaseDbUrl: "postgres://localhost:5432/test",
    adminSessionIdleMinutes: 30,
    adminSessionMaxHours: 12,
    adminMfaEncryptionKey: "test-mfa-key-32-chars-minimum-length",
    workerSecret: "test-worker-secret",
    opsMonitorSecret: "test-monitoring-secret",
    cloudflareProxySecret: "",
    email: {
      enabled: false,
      configured: false,
      provider: "resend",
      apiKey: "re_test_123456",
      webhookUrl: "",
      from: "noreply@balancedlife.example",
      fromName: "The Balanced Life",
      replyTo: "support@balancedlife.example",
      domainVerified: false,
      webhookSecret: "whsec_" + Buffer.from("super-secret-signing-key-32bytes").toString("base64"),
      dailyLimit: 100,
      monthlyLimit: 3000,
      transactionalReserve: 20,
      ...overrides,
    },
    security: {
      passwordResetHmacKey: "test-reset-hmac-key-32-chars-minimum",
      unsubscribeHmacKey: "test-unsub-hmac-key-32-chars-minimum",
    },
    webPush: {
      configured: false,
      publicKey: "",
      privateKey: "",
      subject: "mailto:support@balancedlife.example",
    },
  };
}

test("All 17 branded email templates render valid responsive HTML, plain-text, and escape XSS", () => {
  assert.equal(EMAIL_TEMPLATE_CATALOG.length, 17);

  const xss = `<script>alert("xss")</script>`;
  for (const tpl of EMAIL_TEMPLATE_CATALOG) {
    const rendered = renderEmailTemplate(
      tpl.id as EmailTemplateId,
      {
        name: `Ada ${xss}`,
        code: "482913",
        orderNumber: "BLP-20261130-TEST",
        subject: `Update ${xss}`,
        body: `Paragraph 1 ${xss}\n\nParagraph 2`,
        unsubscribeUrl: "https://balanced-life-reader.pages.dev/unsubscribe?token=abc",
      },
      "https://balanced-life-reader.pages.dev",
    );

    assert.ok(rendered.subject.length > 5, `${tpl.id}: subject must be non-empty`);
    assert.ok(/<!doctype html>/i.test(rendered.html), `${tpl.id}: must output full HTML document`);
    assert.ok(rendered.html.includes("#570008"), `${tpl.id}: must use burgundy brand color`);
    assert.ok(rendered.html.includes("#FAF5ED"), `${tpl.id}: must use cream background`);
    assert.ok(rendered.html.includes("#D5A52B"), `${tpl.id}: must use gold accent`);
    assert.ok(/@media.*max-width:\s*600px/i.test(rendered.html), `${tpl.id}: must include mobile CSS`);
    assert.ok(!rendered.html.includes("<script>"), `${tpl.id}: must escape raw HTML/script tags`);
    assert.ok(!rendered.html.includes(".vercel.app"), `${tpl.id}: must not contain stale vercel.app URLs`);
    assert.ok(rendered.text.trim().length > 20, `${tpl.id}: must output plain-text alternative`);

    if (tpl.category === "transactional") {
      assert.ok(
        !rendered.html.includes("Manage email preferences") && !rendered.html.includes("unsubscribe?token="),
        `${tpl.id}: transactional email must not include marketing/unsubscribe links`,
      );
    } else {
      assert.ok(
        /unsubscribe/i.test(rendered.html),
        `${tpl.id}: optional email must include unsubscribe link`,
      );
    }
  }
});

test("Resend provider enforces explicit enablement and verified sender-domain gate in production", async () => {
  const disabledCfg = makeConfig({ enabled: false, configured: false, domainVerified: false }, true);
  const res1 = await sendViaProvider(disabledCfg, {
    to: "reader@example.com",
    subject: "Test",
    html: "<p>Hello</p>",
    text: "Hello",
  });
  assert.equal(res1.ok, false);
  assert.match(res1.error || "", /disabled/i);

  const unverifiedDomainCfg = makeConfig({ enabled: true, configured: true, domainVerified: false }, true);
  const res2 = await sendViaProvider(unverifiedDomainCfg, {
    to: "reader@example.com",
    subject: "Test",
    html: "<p>Hello</p>",
    text: "Hello",
  });
  assert.equal(res2.ok, false);
  assert.match(res2.error || "", /domain/i);

  const captureCfg = makeConfig({ enabled: true, configured: true, provider: "capture", domainVerified: false }, false);
  const res3 = await sendViaProvider(captureCfg, {
    to: "reader@example.com",
    subject: "Captured",
    html: "<p>Hello</p>",
    text: "Hello",
    idempotencyKey: "cap-1",
  });
  assert.equal(res3.ok, true);
  assert.match(res3.providerMessageId, /^capture_/);
});

test("Resend Svix HMAC-SHA256 webhook verification validates signatures and rejects tampering/replay", () => {
  const rawSecret = Buffer.from("super-secret-signing-key-32bytes");
  const secret = `whsec_${rawSecret.toString("base64")}`;
  const payload = JSON.stringify({
    type: "email.delivered",
    data: { email_id: "re_msg_123", to: ["reader@example.com"] },
  });
  const svixId = "msg_test_001";
  const svixTimestamp = String(Math.floor(Date.now() / 1000));
  const sig = crypto
    .createHmac("sha256", rawSecret)
    .update(`${svixId}.${svixTimestamp}.${payload}`)
    .digest("base64");

  assert.equal(
    verifyResendWebhookRequest({
      secret,
      rawBody: payload,
      svixId,
      svixTimestamp,
      svixSignature: `v1,${sig}`,
      sharedSecretHeader: "",
    }),
    true,
  );

  // Tampered body must fail
  assert.equal(
    verifyResendWebhookRequest({
      secret,
      rawBody: payload + " ",
      svixId,
      svixTimestamp,
      svixSignature: `v1,${sig}`,
      sharedSecretHeader: "",
    }),
    false,
  );

  // Stale timestamp (> 5 min) must fail
  const staleTs = String(Math.floor(Date.now() / 1000) - 600);
  const staleSig = crypto
    .createHmac("sha256", rawSecret)
    .update(`${svixId}.${staleTs}.${payload}`)
    .digest("base64");
  assert.equal(
    verifyResendWebhookRequest({
      secret,
      rawBody: payload,
      svixId,
      svixTimestamp: staleTs,
      svixSignature: `v1,${staleSig}`,
      sharedSecretHeader: "",
    }),
    false,
  );
});

test("Unsubscribe token round-trips and rejects tampered signatures", () => {
  const cfg = makeConfig();
  const token = createUnsubscribeToken(cfg, 42, "daily_reminder");
  const parsed = verifyUnsubscribeToken(cfg, token);
  assert.deepEqual(parsed, { userId: 42, scope: "daily_reminder" });
  assert.equal(verifyUnsubscribeToken(cfg, token + "x"), null);
});

test("Password reset prevents account enumeration when email is disabled or quota is exhausted", async () => {
  const queries: string[] = [];
  const fakeSql = (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(q);
    if (q.includes("FROM public.users WHERE email =")) {
      return Promise.resolve([{ id: 7, name: "Ada", email: "ada@example.com", status: "active" }]);
    }
    if (q.includes("FROM public.password_reset_codes") || q.includes("FROM public.password_reset_rate_events")) {
      return Promise.resolve([]);
    }
    if (q.includes("reserve_email_quota_slot")) {
      return Promise.resolve([{ allowed: false, daily_used: 100, monthly_used: 100, reason: "Daily sending limit reached" }]);
    }
    return Promise.resolve([]);
  };
  (fakeSql as unknown as { begin: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }).begin = (fn) =>
    fn(fakeSql);

  // Case 1: Email disabled -> still returns neutral 200 response, never 503 or code
  const disabledCfg = makeConfig({ enabled: false, configured: false }, true);
  const resDisabled = await requestPasswordResetCode(fakeSql as never, disabledCfg, {
    actorType: "reader",
    email: "ada@example.com",
    ip: "127.0.0.1",
    requestId: "req-disabled",
  });
  assert.equal(resDisabled.ok, true);
  assert.match(resDisabled.message, /If an account exists/i);
  assert.equal("code" in resDisabled, false);

  // Case 2: Quota exhausted -> still returns identical neutral response (zero enumeration)
  const enabledCfg = makeConfig({ enabled: true, configured: true, provider: "capture" }, false);
  const resQuota = await requestPasswordResetCode(fakeSql as never, enabledCfg, {
    actorType: "reader",
    email: "ada@example.com",
    ip: "127.0.0.1",
    requestId: "req-quota",
  });
  assert.deepEqual(resQuota, resDisabled);
});

test("Password reset persists hashed challenge BEFORE delivery and rolls back quota + challenge on provider failure", async () => {
  const order: string[] = [];
  const fakeSql = (strings: TemplateStringsArray, ..._values: unknown[]) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    if (q.includes("FROM public.users WHERE email =")) {
      return Promise.resolve([{ id: 9, name: "Tunde", email: "tunde@example.com", status: "active" }]);
    }
    if (q.includes("SELECT created_at FROM public.password_reset_codes")) {
      return Promise.resolve([]);
    }
    if (q.includes("reserve_email_quota_slot")) {
      order.push("reserve_quota");
      return Promise.resolve([{ allowed: true, daily_used: 1, monthly_used: 1, reason: "Reserved" }]);
    }
    if (q.includes("INSERT INTO public.password_reset_codes")) {
      order.push("insert_challenge");
      return Promise.resolve([{ id: 55 }]);
    }
    if (q.includes("release_email_quota_slot")) {
      order.push("release_quota");
      return Promise.resolve([]);
    }
    if (q.includes("UPDATE public.password_reset_codes")) {
      if (q.includes("status = 'invalidated'")) order.push("invalidate_challenge");
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };
  (fakeSql as unknown as { begin: (fn: (tx: unknown) => Promise<unknown>) => Promise<unknown> }).begin = (fn) =>
    fn(fakeSql);

  // Force provider failure by pointing Resend to an invalid API key / mocked fetch failure
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    order.push("provider_call");
    return new Response(JSON.stringify({ message: "Resend temporary error" }), { status: 503 });
  }) as typeof fetch;

  try {
    const cfg = makeConfig({ enabled: true, configured: true, provider: "resend", domainVerified: true }, true);
    const res = await requestPasswordResetCode(fakeSql as never, cfg, {
      actorType: "reader",
      email: "tunde@example.com",
      ip: "127.0.0.1",
      requestId: "req-rollback",
    });
    assert.equal(res.ok, true);
    assert.deepEqual(order, [
      "reserve_quota",
      "invalidate_challenge",
      "insert_challenge",
      "provider_call",
      "release_quota",
      "invalidate_challenge",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Email worker and scheduled reminders skip cleanly when email delivery is disabled", async () => {
  const disabledCfg = makeConfig({ enabled: false, configured: false }, true);
  let dbCalled = false;
  const fakeSql = () => {
    dbCalled = true;
    return Promise.resolve([]);
  };

  const rem = await evaluateScheduledEmailReminders(fakeSql as never, disabledCfg);
  assert.equal(rem.skipped, true);
  assert.equal(rem.reason, "email_disabled");

  const batch = await runEmailWorkerBatch(fakeSql as never, disabledCfg, 25);
  assert.equal(batch.skipped, true);
  assert.equal(batch.claimed, 0);
  assert.equal(dbCalled, false, "Must not claim or mutate DB rows while email delivery is disabled");
});

test("Historical backlog neutralization cancels stale pending jobs and campaigns before cutover", async () => {
  const fakeSql = (strings: TemplateStringsArray) => {
    const q = strings.join("?");
    if (q.includes("UPDATE public.email_queue")) return Promise.resolve([{ id: 1 }, { id: 2 }]);
    if (q.includes("UPDATE public.email_campaigns")) return Promise.resolve([{ id: 10 }]);
    return Promise.resolve([]);
  };
  const summary = await neutralizeHistoricalPendingEmails(fakeSql as never, "2026-11-30T17:00:00.000Z");
  assert.equal(summary.cancelledQueueJobs, 2);
  assert.equal(summary.cancelledCampaigns, 1);
  assert.equal(summary.cutoffIso, "2026-11-30T17:00:00.000Z");
});
