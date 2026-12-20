import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  redactSensitiveText,
  sanitizeRequestId,
} from "../supabase/functions/_shared/telemetry.ts";
import {
  checkEndpoint,
  evaluateOpsPayload,
} from "../scripts/ops/monitor-health.mjs";

const ROOT = resolve(import.meta.dirname, "..");

test("Telemetry redaction strips emails, JWTs, bearer tokens, and secret key-value pairs", () => {
  const sample =
    "Auth failed for user@example.com with Bearer abc.def.ghi token=supersecret123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345 password=MySecretPass!";
  const clean = redactSensitiveText(sample);
  assert.equal(clean.includes("user@example.com"), false);
  assert.equal(clean.includes("abc.def.ghi"), false);
  assert.equal(clean.includes("supersecret123"), false);
  assert.equal(clean.includes("eyJhbGciOiJIUzI1NiJ9"), false);
  assert.equal(clean.includes("MySecretPass"), false);
  assert.match(clean, /\[REDACTED_EMAIL\]/);
  assert.match(clean, /\[REDACTED_JWT\]/);
});

test("Request ID sanitizer accepts valid correlation IDs and replaces unsafe input", () => {
  assert.equal(sanitizeRequestId("req-12345678-abc"), "req-12345678-abc");
  const generated = sanitizeRequestId("bad header\r\nInjected: 1");
  assert.notEqual(generated, "bad header\r\nInjected: 1");
  assert.ok(generated.length >= 16);
});

test("Edge Function contracts separate liveness (/health) from DB readiness (/ready) and protect /admin/ops/health", () => {
  const publicRoutes = readFileSync(
    resolve(ROOT, "supabase/functions/_shared/routes/public.ts"),
    "utf8",
  );
  const apiIndex = readFileSync(
    resolve(ROOT, "supabase/functions/balanced-life-api/index.ts"),
    "utf8",
  );
  const adminRoutes = readFileSync(
    resolve(ROOT, "supabase/functions/_shared/routes/admin.ts"),
    "utf8",
  );
  const workerIndex = readFileSync(
    resolve(ROOT, "supabase/functions/balanced-life-worker/index.ts"),
    "utf8",
  );

  // Liveness route must exist separately from readiness route on /api/v1/*
  assert.match(publicRoutes, /router\.get\("\/api\/v1\/health"/);
  assert.match(publicRoutes, /router\.get\("\/api\/v1\/ready"/);
  assert.match(apiIndex, /pathname === "\/api\/v1\/ready"/);
  assert.match(apiIndex, /X-Request-Id/);

  // Ops health must require authenticated admin permission or dedicated read-only X-Monitor-Secret
  assert.match(adminRoutes, /router\.get\("\/api\/v1\/admin\/ops\/health"/);
  assert.match(adminRoutes, /requireAdminPermission\(ctx,\s*"audit\.read"\)/);
  assert.match(adminRoutes, /router\.get\("\/api\/v1\/ops\/health"/);
  assert.match(adminRoutes, /x-monitor-secret/);
  assert.match(adminRoutes, /balanced_life_ops_monitor_secret/);
  assert.equal(adminRoutes.includes("'balanced_life_worker_secret'"), false);
  // Must query actual public.settings table, never nonexistent public.app_settings
  assert.match(adminRoutes, /FROM public\.settings WHERE key = 'last_verified_backup_at'/);
  assert.equal(adminRoutes.includes("public.app_settings"), false);

  // Worker must propagate X-Request-Id and structured error logging
  assert.match(workerIndex, /X-Request-Id/);
  assert.match(workerIndex, /logStructuredError/);
});

test("Monitor ops evaluator treats missing backup records as unhealthy once automated backups are enabled and detects scheduler/push/DB failures", () => {
  const nowIso = new Date().toISOString();
  const staleSchedIso = new Date(Date.now() - 45 * 60_000).toISOString();

  // Missing backup record is unhealthy when automated backups are enabled
  const missingWhenEnabled = evaluateOpsPayload(
    {
      database: { usagePercent: 12 },
      notifications: {
        failedDeliveries24h: 0,
        schedulerLastRun: { status: "succeeded", endTime: nowIso },
      },
      backups: { status: "not_recorded", ageHours: null },
    },
    { automatedBackupsEnabled: true },
  );
  const backupCheckEnabled = missingWhenEnabled.find((c) => c.name === "backup_freshness");
  assert.equal(backupCheckEnabled?.ok, false);
  assert.equal(backupCheckEnabled?.detail, "missing_required_backup_record");

  // Fresh backup + healthy scheduler passes when automated backups are enabled
  const healthy = evaluateOpsPayload(
    {
      database: { usagePercent: 25 },
      notifications: {
        failedDeliveries24h: 2,
        schedulerLastRun: { status: "succeeded", endTime: nowIso },
      },
      backups: { status: "fresh", ageHours: 3.2 },
    },
    { automatedBackupsEnabled: true },
  );
  assert.equal(healthy.every((c) => c.ok), true);

  // Stalled scheduler, push failure spike, stale backup, and critical DB usage all fail
  const degraded = evaluateOpsPayload(
    {
      database: { usagePercent: 88 },
      notifications: {
        failedDeliveries24h: 30,
        schedulerLastRun: { status: "succeeded", endTime: staleSchedIso },
      },
      backups: { status: "stale", ageHours: 29.5 },
    },
    { automatedBackupsEnabled: true },
  );
  assert.equal(degraded.find((c) => c.name === "supabase_db_capacity")?.ok, false);
  assert.equal(degraded.find((c) => c.name === "notification_scheduler")?.ok, false);
  assert.equal(degraded.find((c) => c.name === "push_delivery_health")?.ok, false);
  assert.equal(degraded.find((c) => c.name === "backup_freshness")?.ok, false);
});

test("Monitor endpoint check fails immediately on unexpected redirects (e.g. to www.cossyteens.com)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("", {
      status: 301,
      headers: { location: "https://www.cossyteens.com/" },
    })) as typeof fetch;
  try {
    const res = await checkEndpoint(
      "reader_pwa",
      "https://devotional.cossyteens.com",
      (status: number, text: string, meta?: { location?: string }) =>
        status === 200 &&
        !meta?.location &&
        /the balanced life devotional/i.test(text),
    );
    assert.equal(res.ok, false);
    assert.equal(res.status, 301);
    assert.match(res.detail, /unexpected_redirect_http_301_to_https:\/\/www\.cossyteens\.com\//);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AES-256-GCM backup crypto round-trips cleanly and rejects tampered ciphertext or wrong passphrase", () => {
  const dir = mkdtempSync(join(tmpdir(), "balanced-crypto-test-"));
  const plain = join(dir, "sample.dump");
  const enc = join(dir, "sample.dump.enc");
  const dec = join(dir, "sample.restored.dump");
  const script = resolve(ROOT, "scripts/ops/backup-crypto.mjs");
  const pass = "test-authenticated-gcm-passphrase-2027";
  try {
    writeFileSync(plain, "BALANCED_LIFE_PG_DUMP_PAYLOAD_2027", "utf8");
    execFileSync("node", [script, "encrypt", plain, enc], {
      env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: pass },
    });
    execFileSync("node", [script, "decrypt", enc, dec], {
      env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: pass },
    });
    assert.equal(readFileSync(dec, "utf8"), "BALANCED_LIFE_PG_DUMP_PAYLOAD_2027");

    // Wrong passphrase must fail
    assert.throws(() => {
      execFileSync("node", [script, "decrypt", enc, dec], {
        env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: "wrong-passphrase-2027-should-fail" },
        stdio: "pipe",
      });
    });

    // Flipping 1 bit in ciphertext must fail GCM authentication
    const bytes = readFileSync(enc);
    bytes[bytes.length - 1] ^= 0xff;
    writeFileSync(enc, bytes);
    assert.throws(() => {
      execFileSync("node", [script, "decrypt", enc, dec], {
        env: { ...process.env, BACKUP_ENCRYPTION_PASSPHRASE: pass },
        stdio: "pipe",
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Controlled pilot bank transfer authorization fails closed on empty allowlist and binds to authenticated user ID", async () => {
  const { isBankTransferAllowedForUser } = await import(
    "../supabase/functions/_shared/config.ts"
  );
  const baseConfig = {
    environment: "production",
    isProduction: true,
    appOrigin: "https://balanced-life-reader.pages.dev",
    adminOrigin: "https://balanced-life-admin.pages.dev",
    allowedReaderOrigins: new Set(["https://balanced-life-reader.pages.dev"]),
    allowedAdminOrigins: new Set(["https://balanced-life-admin.pages.dev"]),
    supabaseUrl: "https://example.supabase.co",
    supabaseDbUrl: "",
    adminMfaEncryptionKey: "",
    adminSessionIdleMinutes: 30,
    adminSessionMaxHours: 8,
    workerSecret: "",
    opsMonitorSecret: "",
    cloudflareProxySecret: "",
    email: {
      enabled: false,
      configured: false,
      provider: "none" as const,
      apiKey: "",
      webhookUrl: "",
      webhookSecret: "",
      from: "",
      fromName: "",
      replyTo: "",
      domainVerified: false,
      dailyLimit: 100,
      monthlyLimit: 3000,
      transactionalReserve: 20,
    },
    security: { passwordResetHmacKey: "", unsubscribeHmacKey: "" },
    webPush: { configured: false, publicKey: null, privateKey: "", subject: "" },
  };

  // Pilot mode enabled + missing/empty allowlist MUST fail closed
  assert.equal(
    isBankTransferAllowedForUser(
      { ...baseConfig, bankTransferPilotMode: true, bankTransferAllowedUserIds: new Set() },
      { id: 160, email: "payment-test@cossyteens.com" },
    ),
    false,
  );
  assert.equal(
    isBankTransferAllowedForUser(
      { ...baseConfig, bankTransferPilotMode: true },
      { id: 160, email: "payment-test@cossyteens.com" },
    ),
    false,
  );

  // Pilot mode enabled + user ID allowlist binds strictly to authenticated user ID
  const pilotConfig = {
    ...baseConfig,
    bankTransferPilotMode: true,
    bankTransferAllowedUserIds: new Set([160]),
    bankTransferAllowedEmails: new Set(["payment-test@cossyteens.com"]),
  };
  assert.equal(isBankTransferAllowedForUser(pilotConfig, null), false);
  assert.equal(
    isBankTransferAllowedForUser(pilotConfig, { id: 160, email: "payment-test@cossyteens.com" }),
    true,
  );
  // Different user ID with same email MUST be denied
  assert.equal(
    isBankTransferAllowedForUser(pilotConfig, { id: 161, email: "payment-test@cossyteens.com" }),
    false,
  );
  // Same user ID with mismatched email MUST be denied when email allowlist is also set
  assert.equal(
    isBankTransferAllowedForUser(pilotConfig, { id: 160, email: "other@example.com" }),
    false,
  );

  // Non-pilot mode with empty allowlists opens checkout
  assert.equal(
    isBankTransferAllowedForUser(
      { ...baseConfig, bankTransferPilotMode: false, bankTransferAllowedUserIds: new Set(), bankTransferAllowedEmails: new Set() },
      null,
    ),
    true,
  );
});
