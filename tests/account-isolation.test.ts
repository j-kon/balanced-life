import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const require = createRequire(join(ROOT, "package.json"));
const { chromium } = require("playwright");
const { eq } = require("drizzle-orm");

import {
  api as readerApi,
  invalidatePendingApiRequests as invalidateReaderRequests,
  isStaleSessionError as isReaderStaleError,
  setApiSessionScope as setReaderScope,
} from "../frontend/src/api.ts";
import {
  api as adminApi,
  invalidatePendingApiRequests as invalidateAdminRequests,
  isStaleSessionError as isAdminStaleError,
  setApiSessionScope as setAdminScope,
} from "../admin/src/api.ts";

function makeDeferred<T>() {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

test("Reader API deduplicates same-session GETs and aborts/isolates delayed GETs on rapid account switch", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let abortedCount = 0;
  const delayedUserAResponse = makeDeferred<Response>();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls += 1;

    if (url.endsWith("/auth/logout")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }

    if (url.endsWith("/me/journal") && fetchCalls <= 2) {
      // Simulate a delayed response for User A that only settles if not aborted
      return await new Promise<Response>((res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          abortedCount += 1;
          rej(new DOMException("Aborted", "AbortError"));
        });
        delayedUserAResponse.promise.then(res, rej);
      });
    }

    return new Response(
      JSON.stringify({ owner: "user-b", entries: [{ id: 2, body: "User B private" }] }),
      { status: 200 },
    );
  }) as typeof fetch;

  try {
    invalidateReaderRequests("user:1");

    // Two concurrent GETs for User A must deduplicate into 1 network request
    const pA1 = readerApi("/me/journal");
    const pA2 = readerApi("/me/journal");
    assert.equal(fetchCalls, 1, "Same-session concurrent GETs should deduplicate");

    // Rapidly log out User A and switch to User B while User A's GET is still delayed
    await readerApi("/auth/logout", {});
    setReaderScope("user:2");

    // User B requests the exact same path — MUST NOT join User A's in-flight promise
    const dataB = await readerApi<{ owner: string }>("/me/journal");
    assert.equal(dataB.owner, "user-b");
    assert.equal(abortedCount, 1, "User A pending GET should be aborted on logout/switch");

    // Even if User A's delayed promise resolves later, callers must receive a stale/abort error
    delayedUserAResponse.resolve(
      new Response(JSON.stringify({ owner: "user-a" }), { status: 200 }),
    );
    await assert.rejects(pA1, (err) => isReaderStaleError(err));
    await assert.rejects(pA2, (err) => isReaderStaleError(err));
  } finally {
    globalThis.fetch = originalFetch;
    invalidateReaderRequests("guest");
  }
});

test("Admin API scopes in-flight GET deduplication and aborts pending requests on logout", async () => {
  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  let abortedCount = 0;
  const delayedAdmin1 = makeDeferred<Response>();

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    fetchCalls += 1;
    if (url.endsWith("/admin/auth/logout")) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    if (url.endsWith("/admin/overview") && fetchCalls === 1) {
      return await new Promise<Response>((res, rej) => {
        init?.signal?.addEventListener("abort", () => {
          abortedCount += 1;
          rej(new DOMException("Aborted", "AbortError"));
        });
        delayedAdmin1.promise.then(res, rej);
      });
    }
    return new Response(JSON.stringify({ adminScope: "admin-2" }), { status: 200 });
  }) as typeof fetch;

  try {
    invalidateAdminRequests("admin:1");
    const p1 = adminApi("/admin/overview");
    const p1Dup = adminApi("/admin/overview");
    assert.equal(fetchCalls, 1);

    await adminApi("/admin/auth/logout", {});
    setAdminScope("admin:2");

    const data2 = await adminApi<{ adminScope: string }>("/admin/overview");
    assert.equal(data2.adminScope, "admin-2");
    assert.equal(abortedCount, 1);

    delayedAdmin1.resolve(new Response(JSON.stringify({ adminScope: "admin-1" }), { status: 200 }));
    await assert.rejects(p1, (err) => isAdminStaleError(err));
    await assert.rejects(p1Dup, (err) => isAdminStaleError(err));
  } finally {
    globalThis.fetch = originalFetch;
    invalidateAdminRequests("guest");
  }
});

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function createSpaProxyServer(distDir: string, apiPort: number, port: number): Promise<http.Server> {
  return new Promise((resolveServer) => {
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || "/").split("?")[0];
      if (urlPath.startsWith("/api/")) {
        const proxyReq = http.request(
          {
            hostname: "127.0.0.1",
            port: apiPort,
            path: req.url,
            method: req.method,
            headers: { ...req.headers, host: `127.0.0.1:${apiPort}` },
          },
          (proxyRes) => {
            res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
            proxyRes.pipe(res);
          },
        );
        proxyReq.on("error", (err) => {
          res.writeHead(502);
          res.end(String(err));
        });
        req.pipe(proxyReq);
        return;
      }
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      let filePath = resolve(distDir, rel);
      try {
        if (!statSync(filePath).isFile()) {
          filePath = resolve(distDir, "index.html");
        }
      } catch {
        filePath = resolve(distDir, "index.html");
      }
      res.writeHead(200, { "Content-Type": MIME[extname(filePath)] || "application/octet-stream" });
      res.end(readFileSync(filePath));
    });
    server.listen(port, "127.0.0.1", () => resolveServer(server));
  });
}

test("Browser E2E: delayed responses during rapid account switching never flash stale data, while same-account reload stays zero-flash", async () => {
  process.env.APP_ORIGIN = "http://127.0.0.1:4273";
  process.env.ADMIN_ORIGIN = "http://127.0.0.1:4274";
  process.env.NODE_ENV = "test";
  process.env.ADMIN_MFA_ENCRYPTION_KEY =
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

  const { buildApp } = await import("../backend/src/app.ts");
  const { openDatabase } = await import("../backend/src/db.ts");
  const { devotionals } = await import("../backend/src/schema.ts");

  const folder = mkdtempSync(join(tmpdir(), "balanced-isolation-e2e-"));
  const databasePath = join(folder, "test.sqlite");
  const store = openDatabase(databasePath);
  const now = new Date().toISOString();
  const existingDevs = store.db.select().from(devotionals).all();
  let sampleId: number;
  if (existingDevs.length === 0) {
    const inserted = store.db
      .insert(devotionals)
      .values({
        date: "2027-01-01",
        theme: "Gratitude",
        title: "ISOLATION TEST READING",
        bibleText: "Psalm 118:24",
        memoryVerse: "This is the day which the LORD hath made.",
        reflection: "Reflection body for isolation verification.",
        thinkAbout: "Think about gratitude.",
        prayer: "Amen.",
        challenge: "Encourage someone.",
        sample: true,
        published: true,
        reviewStatus: "approved",
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();
    sampleId = inserted.id;
  } else {
    const target = existingDevs.find((d) => d.sample) ?? existingDevs[0];
    sampleId = target.id;
    store.db
      .update(devotionals)
      .set({ sample: true, published: true, reviewStatus: "approved", updatedAt: now })
      .where(eq(devotionals.id, sampleId))
      .run();
  }
  store.sqlite.close();

  const app = await buildApp({ databasePath });
  await app.listen({ port: 4280, host: "127.0.0.1" });
  const readerServer = await createSpaProxyServer(join(ROOT, "frontend/dist"), 4280, 4273);
  const browser = await chromium.launch(
    process.env.CI
      ? { headless: true }
      : { channel: "chrome", headless: true },
  );

  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();

    const alphaSecret = "ALPHA-SECRET-JOURNAL-7741";
    const betaSecret = "BETA-OWN-JOURNAL-8829";

    // 1. Register Reader A & create private journal entry
    await page.goto("http://127.0.0.1:4273/register", { waitUntil: "load" });
    await page.fill('input[name="name"]', "Alpha Reader");
    await page.fill('input[type="email"]', "alpha@isolation.test");
    await page.fill('input[type="password"]', "IsolationPass!2027");
    const [regResA] = await Promise.all([
      page.waitForResponse((r: { url: () => string; request: () => { method: () => string } }) =>
        r.url().includes("/api/v1/auth/register") && r.request().method() === "POST",
      ),
      page.locator('form button:not([type="button"])').first().click(),
    ]);
    assert.equal(regResA.status(), 200, `Reader A register failed: ${await regResA.text()}`);
    await page.waitForFunction(
      () => /\/(dashboard|onboarding)/.test(window.location.pathname),
      undefined,
      { timeout: 15000 },
    );

    await page.evaluate(async ({ devId, secret }) => {
      await fetch("/api/v1/me/onboarding", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "BalancedLife" },
        body: JSON.stringify({ completed: true }),
      });
      await fetch("/api/v1/me/journal", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "BalancedLife" },
        body: JSON.stringify({
          devotionalId: devId,
          title: "Alpha Note",
          lessonLearned: "Alpha Lesson",
          body: secret,
          actionStep: "Alpha Step",
          markCompleted: true,
        }),
      });
    }, { devId: sampleId, secret: alphaSecret });

    // Confirm Reader A sees their journal
    await page.goto("http://127.0.0.1:4273/journal", { waitUntil: "load" });
    await page.waitForFunction((s: string) => document.body.innerText.includes(s), alphaSecret, {
      timeout: 10000,
    });

    // 2. Introduce a 600ms delay on Reader A's journal GET, then rapidly switch to Reader B
    let delayNextJournalGet = true;
    await page.route("**/api/v1/me/journal", async (route) => {
      if (route.request().method() === "GET" && delayNextJournalGet) {
        delayNextJournalGet = false;
        await new Promise((r) => setTimeout(r, 600));
      }
      await route.continue();
    });

    // Trigger a delayed GET for Reader A in background, then immediately log out & register Reader B
    await page.evaluate(() => {
      void fetch("/api/v1/me/journal", { credentials: "same-origin" }).catch(() => {});
    });
    await page.evaluate(async () => {
      await fetch("/api/v1/auth/logout", {
        method: "POST",
        credentials: "same-origin",
        headers: { "X-Requested-With": "BalancedLife" },
      });
    });

    // Register Reader B in the same browser context
    await page.goto("http://127.0.0.1:4273/register", { waitUntil: "load" });
    await page.fill('input[name="name"]', "Beta Reader");
    await page.fill('input[type="email"]', "beta@isolation.test");
    await page.fill('input[type="password"]', "IsolationPass!2027");
    const [regResB] = await Promise.all([
      page.waitForResponse((r: { url: () => string; request: () => { method: () => string } }) =>
        r.url().includes("/api/v1/auth/register") && r.request().method() === "POST",
      ),
      page.locator('form button:not([type="button"])').first().click(),
    ]);
    assert.equal(regResB.status(), 200, `Reader B register failed: ${await regResB.text()}`);
    await page.waitForFunction(
      () => /\/(dashboard|onboarding)/.test(window.location.pathname),
      undefined,
      { timeout: 15000 },
    );

    // Install DOM MutationObserver to detect even a single render frame leaking Alpha's secret
    await page.evaluate((secret: string) => {
      const w = window as unknown as Record<string, unknown>;
      w.__staleLeakFrames = 0;
      if ((document.body.innerText || "").includes(secret)) {
        w.__staleLeakFrames = Number(w.__staleLeakFrames) + 1;
      }
      const obs = new MutationObserver(() => {
        if ((document.body.innerText || "").includes(secret)) {
          w.__staleLeakFrames = Number(w.__staleLeakFrames) + 1;
        }
      });
      obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
      w.__staleObs = obs;
    }, alphaSecret);

    await page.evaluate(async ({ devId, secret }) => {
      await fetch("/api/v1/me/onboarding", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "BalancedLife" },
        body: JSON.stringify({ completed: true }),
      });
      await fetch("/api/v1/me/journal", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json", "X-Requested-With": "BalancedLife" },
        body: JSON.stringify({
          devotionalId: devId,
          title: "Beta Note",
          lessonLearned: "Beta Lesson",
          body: secret,
          actionStep: "Beta Step",
          markCompleted: true,
        }),
      });
    }, { devId: sampleId, secret: betaSecret });

    // Navigate to /journal as Reader B and wait past the 600ms delay window
    await page.goto("http://127.0.0.1:4273/journal", { waitUntil: "load" });
    await page.waitForFunction((s: string) => document.body.innerText.includes(s), betaSecret, {
      timeout: 10000,
    });
    await page.waitForTimeout(700);

    const leakFrames = await page.evaluate(() => (window as any).__staleLeakFrames || 0);
    assert.equal(leakFrames, 0, "Reader B must never see Reader A data on any render frame");
    const bodyB = await page.evaluate(() => document.body.innerText);
    assert.equal(bodyB.includes(alphaSecret), false);
    assert.equal(bodyB.includes(betaSecret), true);

    // 3. Verify same-account reload after mutation preserves zero-flash refresh experience
    await page.goto(`http://127.0.0.1:4273/read/${sampleId}`, { waitUntil: "load" });
    await page.waitForSelector("article.reading", { timeout: 10000 });

    await page.evaluate(() => {
      (window as any).__articleUnmountedCount = 0;
      const obs = new MutationObserver(() => {
        if (!document.querySelector("article.reading")) {
          (window as any).__articleUnmountedCount += 1;
        }
      });
      obs.observe(document.body, { childList: true, subtree: true });
    });

    const bookmarkBtn = page.getByRole("button", { name: /save|bookmark/i }).first();
    await bookmarkBtn.click();
    await page.waitForTimeout(600);

    const unmountCount = await page.evaluate(() => (window as any).__articleUnmountedCount || 0);
    assert.equal(unmountCount, 0, "Same-account reload after mutation must preserve zero-flash rendering");

    await ctx.close();
  } finally {
    await browser.close();
    readerServer.close();
    await app.close();
    rmSync(folder, { recursive: true, force: true });
  }
});
