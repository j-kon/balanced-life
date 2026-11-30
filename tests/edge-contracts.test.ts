import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  redactSensitiveText,
  sanitizeRequestId,
} from "../supabase/functions/_shared/telemetry.ts";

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

  // Liveness route must exist separately from readiness route
  assert.match(publicRoutes, /router\.get\("\/health"/);
  assert.match(publicRoutes, /router\.get\("\/ready"/);
  assert.match(apiIndex, /pathname === "\/api\/v1\/ready"/);
  assert.match(apiIndex, /X-Request-Id/);

  // Ops health must require authenticated admin permission
  assert.match(adminRoutes, /router\.get\("\/api\/v1\/admin\/ops\/health"/);
  assert.match(adminRoutes, /requireAdminPermission\(ctx,\s*"audit\.read"\)/);

  // Worker must propagate X-Request-Id and structured error logging
  assert.match(workerIndex, /X-Request-Id/);
  assert.match(workerIndex, /logStructuredError/);
});
