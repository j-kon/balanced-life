import assert from "node:assert/strict";
import crypto from "node:crypto";
import test from "node:test";
import postgres from "postgres";
import type { EdgeEnvConfig } from "../supabase/functions/_shared/config.ts";
import { EdgeRouter, errorToResponse } from "../supabase/functions/_shared/http.ts";
import { registerAuthRoutes } from "../supabase/functions/_shared/routes/auth.ts";
import { registerPublicRoutes } from "../supabase/functions/_shared/routes/public.ts";
import {
  enqueueEmail,
  getEmailQuotaSnapshot,
  requirePasswordResetHmacKey,
} from "../supabase/functions/_shared/email.ts";
import {
  evaluateScheduledEmailReminders,
  runEmailWorkerBatch,
} from "../supabase/functions/_shared/workers.ts";

const PG_URL = process.env.TEST_POSTGRES_URL || "";

if (!PG_URL) {
  test("PostgreSQL Edge integration suite skipped (set TEST_POSTGRES_URL to execute)", { skip: true }, () => {});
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

  const webhookRawSecret = Buffer.from("pg-integration-webhook-secret-32b");
  const webhookSecret = `whsec_${webhookRawSecret.toString("base64")}`;

  function makeConfig(overrides: Partial<EdgeEnvConfig["email"]> = {}, isProduction = true): EdgeEnvConfig {
    return {
      environment: isProduction ? "production" : "development",
      isProduction,
      appOrigin: "https://balanced-life-reader.pages.dev",
      adminOrigin: "https://balanced-life-admin.pages.dev",
      allowedReaderOrigins: new Set(["https://balanced-life-reader.pages.dev"]),
      allowedAdminOrigins: new Set(["https://balanced-life-admin.pages.dev"]),
      supabaseUrl: "https://example.supabase.co",
      supabaseDbUrl: PG_URL,
      adminMfaEncryptionKey: "pg-integration-mfa-encryption-key-32bytes",
      adminSessionIdleMinutes: 30,
      adminSessionMaxHours: 8,
      workerSecret: "pg-integration-worker-secret",
      opsMonitorSecret: "pg-integration-ops-secret",
      cloudflareProxySecret: "",
      paystack: {
        configured: false,
        mode: "unconfigured",
        secretKey: "",
        publicKey: null,
        webhookSecret: "",
      },
      email: {
        enabled: true,
        configured: true,
        provider: "capture",
        apiKey: "re_test_pg_integration",
        webhookUrl: "",
        webhookSecret,
        from: "noreply@mail.balancedlife.example",
        fromName: "The Balanced Life Devotional",
        replyTo: "support@balancedlife.example",
        domainVerified: true,
        dailyLimit: 100,
        monthlyLimit: 3000,
        transactionalReserve: 20,
        ...overrides,
      },
      security: {
        passwordResetHmacKey: "pg-integration-strong-reset-hmac-key-48chars-xyz",
        unsubscribeHmacKey: "pg-integration-strong-unsub-hmac-key-48chars-xyz",
      },
      webPush: {
        configured: false,
        publicKey: null,
        privateKey: "",
        subject: "mailto:support@balancedlife.example",
      },
    };
  }

  const router = new EdgeRouter();
  registerPublicRoutes(router, sql as never);
  registerAuthRoutes(router, sql as never);

  async function invokeRoute(
    config: EdgeEnvConfig,
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const rawBody = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    const url = new URL(`https://api.example.com${path}`);
    const req = new Request(url.toString(), {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: method === "GET" || method === "HEAD" ? undefined : rawBody,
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
        ip: "127.0.0.1",
        userAgent: "pg-integration-test",
        setCookies,
        config,
        user: null,
        admin: null,
        adminSessionTokenHash: null,
        requestId: "pg-int-req-1",
      });
      return { status: 200, json: (data || {}) as Record<string, unknown> };
    } catch (err) {
      const resp = errorToResponse(err, setCookies, "pg-int-req-1", url.pathname, method);
      return { status: resp.status, json: (await resp.json()) as Record<string, unknown> };
    }
  }

  function signSvix(svixId: string, rawBody: string, tsSec = Math.floor(Date.now() / 1000)) {
    const sig = crypto
      .createHmac("sha256", webhookRawSecret)
      .update(`${svixId}.${tsSec}.${rawBody}`)
      .digest("base64");
    return {
      "svix-id": svixId,
      "svix-timestamp": String(tsSec),
      "svix-signature": `v1,${sig}`,
    };
  }

  test.after(async () => {
    await sql.end({ timeout: 5 });
  });

  test("PG Integration: production rejects missing, weak, or placeholder password-reset HMAC secrets", () => {
    const missingCfg = makeConfig({}, true);
    missingCfg.security.passwordResetHmacKey = "";
    assert.throws(() => requirePasswordResetHmacKey(missingCfg), /security configuration is incomplete/i);

    const shortCfg = makeConfig({}, true);
    shortCfg.security.passwordResetHmacKey = "too-short-secret";
    assert.throws(() => requirePasswordResetHmacKey(shortCfg), /security configuration is incomplete/i);

    const placeholderCfg = makeConfig({}, true);
    placeholderCfg.security.passwordResetHmacKey = "balanced-life-reset-hmac";
    assert.throws(() => requirePasswordResetHmacKey(placeholderCfg), /security configuration is incomplete/i);

    const strongCfg = makeConfig({}, true);
    assert.equal(requirePasswordResetHmacKey(strongCfg), strongCfg.security.passwordResetHmacKey);
  });

  test("PG Integration: wrong password reset attempts commit before HTTP 400 and enforce 5-attempt lockout", async () => {
    const cfg = makeConfig({}, true);
    const nowIso = new Date().toISOString();
    const email = `lockout-${Date.now()}@example.com`;

    const [user] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Lockout Tester', ${email}, 'scrypt$dummy$hash', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;

    // Request a reset code via actual route handler
    const reqRes = await invokeRoute(cfg, "POST", "/api/v1/auth/forgot-password", { email });
    assert.equal(reqRes.status, 200);
    assert.equal(reqRes.json.ok, true);

    const [initialChallenge] = await sql`
      SELECT id, attempt_count, max_attempts, status
      FROM public.password_reset_codes
      WHERE actor_type = 'reader' AND email = ${email}
      ORDER BY id DESC LIMIT 1
    `;
    assert.ok(initialChallenge, "Challenge must be persisted in PostgreSQL");
    assert.equal(Number(initialChallenge.attempt_count), 0);
    assert.equal(String(initialChallenge.status), "active");

    // 4 wrong attempts -> each must return 400 AND commit attempt_count increment in PostgreSQL
    for (let i = 1; i <= 4; i++) {
      const verifyRes = await invokeRoute(cfg, "POST", "/api/v1/auth/verify-reset-code", {
        email,
        code: "000000",
      });
      assert.equal(verifyRes.status, 400, `Attempt ${i} should return HTTP 400`);

      const [afterWrong] = await sql`
        SELECT attempt_count, status FROM public.password_reset_codes WHERE id = ${Number(initialChallenge.id)}
      `;
      assert.equal(Number(afterWrong.attempt_count), i, `Attempt ${i} must be committed in PostgreSQL`);
      assert.equal(String(afterWrong.status), "active");
    }

    // 5th wrong attempt -> must return 429 AND lock challenge in PostgreSQL
    const fifthRes = await invokeRoute(cfg, "POST", "/api/v1/auth/verify-reset-code", {
      email,
      code: "000000",
    });
    assert.equal(fifthRes.status, 429, "5th wrong attempt must trigger HTTP 429 lockout");

    const [lockedRow] = await sql`
      SELECT attempt_count, status, invalidated_at
      FROM public.password_reset_codes
      WHERE id = ${Number(initialChallenge.id)}
    `;
    assert.equal(Number(lockedRow.attempt_count), 5);
    assert.equal(String(lockedRow.status), "locked");
    assert.ok(lockedRow.invalidated_at, "Locked challenge must record invalidated_at");

    // Subsequent attempt against locked challenge is rejected
    const sixthRes = await invokeRoute(cfg, "POST", "/api/v1/auth/verify-reset-code", {
      email,
      code: "123456",
    });
    assert.equal(sixthRes.status, 400);
    assert.ok(user.id);
  });

  test("PG Integration: concurrent password reset requests obey advisory-locked cooldown and hourly rate limit", async () => {
    const cfg = makeConfig({}, true);
    const nowIso = new Date().toISOString();
    const email = `concurrent-${Date.now()}@example.com`;

    await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Race Tester', ${email}, 'scrypt$dummy$hash', 'reader', 'active', ${nowIso}, ${nowIso})
    `;

    // Fire 6 simultaneous forgot-password requests
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        invokeRoute(cfg, "POST", "/api/v1/auth/forgot-password", { email }),
      ),
    );
    for (const r of results) {
      assert.equal(r.status, 200);
    }

    const emailHmac = crypto
      .createHmac("sha256", cfg.security.passwordResetHmacKey)
      .update(`reader:${email}`)
      .digest("hex");

    const rateRows = await sql`
      SELECT id FROM public.password_reset_rate_events
      WHERE actor_type = 'reader' AND email_hmac = ${emailHmac}
    `;
    assert.equal(rateRows.length, 1, "Advisory lock must allow only 1 rate event within cooldown window");

    const challengeRows = await sql`
      SELECT id FROM public.password_reset_codes
      WHERE actor_type = 'reader' AND email = ${email}
    `;
    assert.equal(challengeRows.length, 1, "Advisory lock must persist only 1 challenge during concurrent burst");

    // Seed 4 additional older rate events (> 60s ago, < 1h ago) -> total 5 in past hour
    for (let i = 2; i <= 5; i++) {
      const pastIso = new Date(Date.now() - i * 120_000).toISOString();
      await sql`
        INSERT INTO public.password_reset_rate_events (actor_type, email_hmac, ip_hash, created_at)
        VALUES ('reader', ${emailHmac}, 'testhash', ${pastIso})
      `;
    }

    // 6th request in same hour must return 429
    const limitedRes = await invokeRoute(cfg, "POST", "/api/v1/auth/forgot-password", { email });
    assert.equal(limitedRes.status, 429, "Hourly rate limit must reject 6th attempt with HTTP 429");
  });

  test("PG Integration: Resend webhooks match strictly by provider_message_id, deduplicate, and resist out-of-order downgrades", async () => {
    const cfg = makeConfig({}, true);
    const nowIso = new Date().toISOString();
    const email = `webhook-${Date.now()}@example.com`;

    const [user] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Webhook Reader', ${email}, 'scrypt$dummy$hash', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;
    await sql`
      INSERT INTO public.notification_preferences (
        user_id, email_daily_reminder_enabled, email_announcements_enabled, updated_at
      ) VALUES (${Number(user.id)}, true, true, ${nowIso})
    `;

    const msgA = `re_msg_a_${Date.now()}`;
    const msgB = `re_msg_b_${Date.now()}`;

    const [rowA] = await sql`
      INSERT INTO public.email_queue (
        user_id, recipient_email, recipient_name, template_key, channel_kind,
        subject, html_body, text_body, idempotency_key, status,
        provider_name, provider_message_id, attempts, sent_at, created_at, updated_at
      ) VALUES (
        ${Number(user.id)}, ${email}, 'Webhook Reader', 'welcome', 'transactional',
        'Welcome A', '<p>A</p>', 'A', ${`idem_${msgA}`}, 'sent',
        'resend', ${msgA}, 1, ${nowIso}, ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;
    const [rowB] = await sql`
      INSERT INTO public.email_queue (
        user_id, recipient_email, recipient_name, template_key, channel_kind,
        subject, html_body, text_body, idempotency_key, status,
        provider_name, provider_message_id, attempts, sent_at, created_at, updated_at
      ) VALUES (
        ${Number(user.id)}, ${email}, 'Webhook Reader', 'online_access_confirmed', 'transactional',
        'Access B', '<p>B</p>', 'B', ${`idem_${msgB}`}, 'sent',
        'resend', ${msgB}, 1, ${nowIso}, ${nowIso}, ${nowIso}
      )
      RETURNING id
    `;

    // 1. Delivered webhook for msgA
    const deliveredPayload = JSON.stringify({
      type: "email.delivered",
      data: { email_id: msgA, to: [email] },
    });
    const res1 = await invokeRoute(
      cfg,
      "POST",
      "/api/v1/webhooks/email",
      deliveredPayload,
      signSvix("svix_evt_1", deliveredPayload),
    );
    assert.equal(res1.status, 200);
    assert.equal(res1.json.matched, true);
    assert.equal(res1.json.duplicate, false);
    assert.equal(res1.json.updatedQueueId, Number(rowA.id));

    // 2. Duplicate replay of exact same svix-id -> must be deduplicated
    const resDup = await invokeRoute(
      cfg,
      "POST",
      "/api/v1/webhooks/email",
      deliveredPayload,
      signSvix("svix_evt_1", deliveredPayload),
    );
    assert.equal(resDup.status, 200);
    assert.equal(resDup.json.duplicate, true);

    const eventsAfterDup = await sql`
      SELECT id FROM public.email_delivery_events WHERE email_queue_id = ${Number(rowA.id)}
    `;
    assert.equal(eventsAfterDup.length, 1, "Duplicate webhook must not insert a second delivery event");

    // 3. Out-of-order 'email.sent' and 'email.delivery_delayed' must NOT downgrade 'delivered'
    const lateSentPayload = JSON.stringify({
      type: "email.sent",
      data: { email_id: msgA, to: [email] },
    });
    const resLate = await invokeRoute(
      cfg,
      "POST",
      "/api/v1/webhooks/email",
      lateSentPayload,
      signSvix("svix_evt_2", lateSentPayload),
    );
    assert.equal(resLate.status, 200);
    assert.equal(resLate.json.updatedQueueId, null);

    const [afterLate] = await sql`SELECT status FROM public.email_queue WHERE id = ${Number(rowA.id)}`;
    assert.equal(String(afterLate.status), "delivered", "Out-of-order sent event must not downgrade delivered");

    // 4. Unmatched provider_message_id bounce -> must NOT mutate rowA or rowB, but MUST suppress reader
    const unmatchedBounce = JSON.stringify({
      type: "email.bounced",
      data: { email_id: "re_unknown_99999", to: [email], bounce: { message: "Mailbox full" } },
    });
    const resUnmatched = await invokeRoute(
      cfg,
      "POST",
      "/api/v1/webhooks/email",
      unmatchedBounce,
      signSvix("svix_evt_3", unmatchedBounce),
    );
    assert.equal(resUnmatched.status, 200);
    assert.equal(resUnmatched.json.matched, false);
    assert.equal(resUnmatched.json.updatedQueueId, null);
    assert.equal(resUnmatched.json.suppressedUserId, Number(user.id));

    const [rowAAfter] = await sql`SELECT status FROM public.email_queue WHERE id = ${Number(rowA.id)}`;
    const [rowBAfter] = await sql`SELECT status FROM public.email_queue WHERE id = ${Number(rowB.id)}`;
    assert.equal(String(rowAAfter.status), "delivered", "Unmatched event must not modify rowA");
    assert.equal(String(rowBAfter.status), "sent", "Unmatched event must not modify rowB");

    const [prefsAfter] = await sql`
      SELECT email_suppressed_at, email_daily_reminder_enabled, email_announcements_enabled
      FROM public.notification_preferences WHERE user_id = ${Number(user.id)}
    `;
    assert.ok(prefsAfter.email_suppressed_at, "Unmatched bounce must still suppress reader preferences");
    assert.equal(Boolean(prefsAfter.email_daily_reminder_enabled), false);
    assert.equal(Boolean(prefsAfter.email_announcements_enabled), false);
  });

  test("PG Integration: worker revalidates consent, suppression, and account status immediately before dispatch", async () => {
    const cfg = makeConfig({}, true);
    const nowIso = new Date().toISOString();
    const ts = Date.now();

    const [optOutUser] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('OptOut Reader', ${`optout-${ts}@example.com`}, 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;
    const [suppressedUser] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Suppressed Reader', ${`supp-${ts}@example.com`}, 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;
    const [suspendedUser] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Suspended Reader', ${`susp-${ts}@example.com`}, 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;

    await sql`
      INSERT INTO public.notification_preferences (user_id, email_announcements_enabled, email_daily_reminder_enabled, updated_at)
      VALUES
        (${Number(optOutUser.id)}, true, true, ${nowIso}),
        (${Number(suppressedUser.id)}, true, true, ${nowIso}),
        (${Number(suspendedUser.id)}, true, true, ${nowIso})
    `;

    // Enqueue while all 3 are active & opted-in
    const j1 = await enqueueEmail(sql as never, {
      userId: Number(optOutUser.id),
      recipientEmail: `optout-${ts}@example.com`,
      templateKey: "admin_announcement",
      channelKind: "optional_announcements",
      subject: "Announcement",
      htmlBody: "<p>Hi</p>",
      textBody: "Hi",
      idempotencyKey: `reval-optout-${ts}`,
    });
    const j2 = await enqueueEmail(sql as never, {
      userId: Number(suppressedUser.id),
      recipientEmail: `supp-${ts}@example.com`,
      templateKey: "daily_devotional_reminder",
      channelKind: "optional_daily",
      subject: "Daily",
      htmlBody: "<p>Daily</p>",
      textBody: "Daily",
      idempotencyKey: `reval-supp-${ts}`,
    });
    const j3 = await enqueueEmail(sql as never, {
      userId: Number(suspendedUser.id),
      recipientEmail: `susp-${ts}@example.com`,
      templateKey: "welcome",
      channelKind: "transactional",
      subject: "Welcome",
      htmlBody: "<p>Welcome</p>",
      textBody: "Welcome",
      idempotencyKey: `reval-susp-${ts}`,
    });

    // Mutate state AFTER enqueueing and BEFORE worker dispatch
    await sql`
      UPDATE public.notification_preferences
      SET email_announcements_enabled = false, updated_at = ${nowIso}
      WHERE user_id = ${Number(optOutUser.id)}
    `;
    await sql`
      UPDATE public.notification_preferences
      SET email_suppressed_at = ${nowIso}, email_suppressed_reason = 'bounced', updated_at = ${nowIso}
      WHERE user_id = ${Number(suppressedUser.id)}
    `;
    await sql`
      UPDATE public.users
      SET status = 'suspended', updated_at = ${nowIso}
      WHERE id = ${Number(suspendedUser.id)}
    `;

    const quotaBefore = await getEmailQuotaSnapshot(sql as never, cfg);
    const batch = await runEmailWorkerBatch(sql as never, cfg, 50);
    const quotaAfter = await getEmailQuotaSnapshot(sql as never, cfg);

    assert.equal(batch.sent, 0, "None of the 3 invalidated jobs should be sent");
    assert.ok(batch.suppressed >= 3);
    assert.equal(quotaAfter.sentToday, quotaBefore.sentToday, "Skipped/suppressed jobs must consume zero quota");

    const [r1] = await sql`SELECT status FROM public.email_queue WHERE id = ${Number(j1?.id)}`;
    const [r2] = await sql`SELECT status FROM public.email_queue WHERE id = ${Number(j2?.id)}`;
    const [r3] = await sql`SELECT status FROM public.email_queue WHERE id = ${Number(j3?.id)}`;
    assert.equal(String(r1.status), "skipped");
    assert.equal(String(r2.status), "suppressed");
    assert.equal(String(r3.status), "skipped");
  });

  test("PG Integration: devotional reminder emails never expose locked premium content to unauthorized readers", async () => {
    const cfg = makeConfig({}, true);
    const now = new Date("2027-06-15T09:00:00.000Z");
    const nowIso = now.toISOString();
    const ts = Date.now();

    // Seed a published LOCKED (sample = false) devotional for 2027-06-15
    const [dev] = await sql`
      INSERT INTO public.devotionals (
        date, title, theme, bible_text, memory_verse, reflection, think_about, prayer, challenge,
        sample, published, created_at, updated_at
      ) VALUES (
        '2027-06-15', 'Walking in Quiet Strength', 'Stewardship',
        'SECRET_PREMIUM_SCRIPTURE_999', 'SECRET_PREMIUM_VERSE_888',
        'Full premium reflection body', 'Think about this', 'Prayer text', 'Challenge text',
        false, true, ${nowIso}, ${nowIso}
      )
      ON CONFLICT (date) DO UPDATE SET
        bible_text = 'SECRET_PREMIUM_SCRIPTURE_999',
        memory_verse = 'SECRET_PREMIUM_VERSE_888',
        sample = false,
        published = true
      RETURNING id
    `;

    const [unauthReader] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Unauth Reader', ${`unauth-${ts}@example.com`}, 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;
    const [paidReader] = await sql`
      INSERT INTO public.users (name, email, password_hash, role, status, created_at, updated_at)
      VALUES ('Paid Reader', ${`paid-${ts}@example.com`}, 'scrypt$x$y', 'reader', 'active', ${nowIso}, ${nowIso})
      RETURNING id
    `;

    await sql`
      INSERT INTO public.notification_preferences (
        user_id, email_daily_reminder_enabled, reminder_time, timezone, updated_at
      ) VALUES
        (${Number(unauthReader.id)}, true, '06:30', 'UTC', ${nowIso}),
        (${Number(paidReader.id)}, true, '06:30', 'UTC', ${nowIso})
    `;

    // Grant active digital entitlement ONLY to paidReader (already started, valid through 2028)
    const activeStartIso = new Date(Date.now() - 86_400_000).toISOString();
    await sql`
      INSERT INTO public.digital_entitlements (
        user_id, edition_year, access_type, access_scope, status,
        starts_at, expires_at, duration_months, renewal_count,
        legacy_persistent, legacy_review_required, grant_reason, granted_at, updated_at
      ) VALUES (
        ${Number(paidReader.id)}, 2027, 'paid', 'edition_2027', 'active',
        ${activeStartIso}, '2028-01-01T00:00:00.000Z', 12, 0,
        false, false, 'Integration test', ${nowIso}, ${nowIso}
      )
    `;

    const rem = await evaluateScheduledEmailReminders(sql as never, cfg, now);
    assert.equal(rem.skipped, false);
    assert.ok(rem.dailyEnqueued >= 2);

    const [unauthEmail] = await sql`
      SELECT html_body, text_body FROM public.email_queue
      WHERE idempotency_key = ${`email:daily:${Number(unauthReader.id)}:2027-06-15`}
      LIMIT 1
    `;
    assert.ok(unauthEmail, "Unauthorized reader should receive generic reminder");
    assert.ok(!String(unauthEmail.html_body).includes("SECRET_PREMIUM_SCRIPTURE_999"));
    assert.ok(!String(unauthEmail.html_body).includes("SECRET_PREMIUM_VERSE_888"));
    assert.ok(!String(unauthEmail.text_body).includes("SECRET_PREMIUM_SCRIPTURE_999"));
    assert.ok(!String(unauthEmail.text_body).includes("SECRET_PREMIUM_VERSE_888"));
    assert.ok(!String(unauthEmail.html_body).includes(`/read/${Number(dev.id)}`));

    const [paidEmail] = await sql`
      SELECT html_body, text_body FROM public.email_queue
      WHERE idempotency_key = ${`email:daily:${Number(paidReader.id)}:2027-06-15`}
      LIMIT 1
    `;
    assert.ok(paidEmail, "Paid reader should receive full devotional reminder");
    assert.ok(String(paidEmail.html_body).includes("SECRET_PREMIUM_SCRIPTURE_999"));
    assert.ok(String(paidEmail.html_body).includes("SECRET_PREMIUM_VERSE_888"));
    assert.ok(String(paidEmail.html_body).includes(`/read/${Number(dev.id)}`));
  });
}
