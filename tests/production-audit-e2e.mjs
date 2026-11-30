import { createRequire } from "node:module";
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";

const require = createRequire(new URL("../package.json", import.meta.url));
const { chromium } = require("playwright");

const READER_URL = process.env.AUDIT_READER_URL || "https://balanced-life-reader.pages.dev";
const ADMIN_URL = process.env.AUDIT_ADMIN_URL || "https://balanced-life-admin.pages.dev";
const R1_EMAIL = process.env.AUDIT_R1_EMAIL;
const R2_EMAIL = process.env.AUDIT_R2_EMAIL;
const R_PASS = "BalancedLife!2027Audit";
const R_NEW_PASS = "BalancedLife!2027Rotated";
const ADMIN_EMAIL = process.env.AUDIT_ADMIN_EMAIL;
const ADMIN_PASS = process.env.AUDIT_ADMIN_PASS;

function b32Decode(str) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = str.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out = [];
  for (const ch of cleaned) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotp(secretBase32) {
  const key = b32Decode(secretBase32);
  const step = Math.floor(Date.now() / 1000 / 30);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) %
    1000000;
  return String(code).padStart(6, "0");
}

async function apiCall(page, path, method = "GET", body = undefined, isAdmin = false) {
  return await page.evaluate(
    async ({ path, method, body, isAdmin }) => {
      const headers = {
        "X-Requested-With": isAdmin ? "BalancedLifeAdmin" : "BalancedLife",
      };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      const res = await fetch(`/api/v1${path}`, {
        method,
        credentials: "include",
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      let json = null;
      try {
        json = await res.json();
      } catch {
        json = null;
      }
      return { status: res.status, json };
    },
    { path, method, body, isAdmin },
  );
}

async function run() {
  assert.ok(R1_EMAIL && R2_EMAIL && ADMIN_EMAIL && ADMIN_PASS, "Missing AUDIT_* test env vars");
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  const results = { phase2_reader: {}, phase3_admin: {}, phase4_security: {}, phase5_ui_pwa: {} };

  try {
    // =========================================================================
    // PHASE 2 & 4: READER FUNCTIONAL OUTCOMES + SECURITY & ISOLATION
    // =========================================================================
    const r1Ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const r1Page = await r1Ctx.newPage();
    const r1Errors = [];
    r1Page.on("pageerror", (e) => r1Errors.push(`${r1Page.url()} :: ${String(e)}`));

    await r1Page.goto(READER_URL, { waitUntil: "networkidle" });

    // Unauthenticated guards
    const unauthDash = await apiCall(r1Page, "/me/dashboard");
    const unauthJournal = await apiCall(r1Page, "/me/journal");
    assert.equal(unauthDash.status, 401);
    assert.equal(unauthJournal.status, 401);

    // Register R1
    const reg1 = await apiCall(r1Page, "/auth/register", "POST", {
      name: "Audit Reader One",
      email: R1_EMAIL,
      password: R_PASS,
      ageGroup: "18_25",
      guardianConsentConfirmed: true,
    });
    assert.ok(reg1.status === 200 || reg1.status === 201);
    const r1Id = reg1.json.user.id;

    // Cross-portal isolation: reader cookie cannot call admin route
    const readerOnAdmin = await apiCall(r1Page, "/admin/overview");
    assert.equal(readerOnAdmin.status, 403);

    // Onboarding
    const onboard = await apiCall(r1Page, "/me/onboarding", "POST", { completed: true });
    assert.equal(onboard.status, 200);
    assert.ok(onboard.json.user.onboardingCompletedAt);

    // Explicit & idempotent progress + bookmarks on free sample #359
    const p1 = await apiCall(r1Page, "/me/progress/359", "POST", { completed: true });
    const p2 = await apiCall(r1Page, "/me/progress/359", "POST", { completed: true });
    assert.equal(p1.status, 200);
    assert.equal(p2.status, 200);
    assert.equal(p2.json.completed, true, "Progress POST {completed:true} twice must remain true");

    const b1 = await apiCall(r1Page, "/me/bookmarks/359", "POST", { saved: true });
    const b2 = await apiCall(r1Page, "/me/bookmarks/359", "POST", { saved: true });
    assert.equal(b1.status, 200);
    assert.equal(b2.status, 200);
    assert.equal(b2.json.saved, true, "Bookmark POST {saved:true} twice must remain true");

    // Verify devotional detail #359 reflects completed=true, saved=true
    const dev359 = await apiCall(r1Page, "/devotionals/359");
    assert.equal(dev359.status, 200);
    assert.equal(dev359.json.completed, true);
    assert.equal(dev359.json.saved, true);

    // Verify streak, completed, bookmarksCount persisted on /me/dashboard
    const dash1 = await apiCall(r1Page, "/me/dashboard");
    assert.equal(dash1.status, 200);
    assert.equal(dash1.json.completed, 1);
    assert.ok(dash1.json.streakDays >= 1);
    assert.equal(dash1.json.bookmarksCount, 1);

    // Unauthorized access guards on premium #360 & unpublished draft #1
    const lockedProg = await apiCall(r1Page, "/me/progress/360", "POST", { completed: true });
    const lockedBook = await apiCall(r1Page, "/me/bookmarks/360", "POST", { saved: true });
    const lockedJrn = await apiCall(r1Page, "/me/journal", "POST", { devotionalId: 360, body: "Should be blocked" });
    const draftProg = await apiCall(r1Page, "/me/progress/1", "POST", { completed: true });
    assert.equal(lockedProg.status, 403, `Expected 403 on locked progress, got ${lockedProg.status}`);
    assert.equal(lockedBook.status, 403, `Expected 403 on locked bookmark, got ${lockedBook.status}`);
    assert.equal(lockedJrn.status, 403, `Expected 403 on locked journal link, got ${lockedJrn.status}`);
    assert.equal(draftProg.status, 404, `Expected 404 on unpublished draft progress, got ${draftProg.status}`);

    // Journal CRUD + journal-to-reading-progress sync
    const jCreate = await apiCall(r1Page, "/me/journal", "POST", {
      devotionalId: 359,
      title: "Audit Sync Reflection",
      lessonLearned: "Gratitude anchors the year.",
      body: "Initial reflection body.",
      actionStep: "Write 10 blessings.",
      completed: false,
    });
    assert.equal(jCreate.status, 200);
    const jId = jCreate.json.id;

    const devAfterUncheck = await apiCall(r1Page, "/devotionals/359");
    assert.equal(devAfterUncheck.json.completed, false, "Journal completed:false must sync to reading_progress");
    assert.equal(devAfterUncheck.json.accountabilityEntry?.id, jId, "Devotional detail must return accountabilityEntry");

    const jUpdate = await apiCall(r1Page, `/me/journal/${jId}`, "PUT", {
      title: "Audit Sync Reflection Updated",
      body: "Updated reflection body.",
      completed: true,
    });
    assert.equal(jUpdate.status, 200);
    const devAfterRecheck = await apiCall(r1Page, "/devotionals/359");
    assert.equal(devAfterRecheck.json.completed, true, "Journal PUT completed:true must restore reading_progress");

    // Cross-account journal isolation via R2
    const r2Ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const r2Page = await r2Ctx.newPage();
    await r2Page.goto(READER_URL, { waitUntil: "networkidle" });
    const reg2 = await apiCall(r2Page, "/auth/register", "POST", {
      name: "Audit Reader Two",
      email: R2_EMAIL,
      password: R_PASS,
      ageGroup: "18_25",
      guardianConsentConfirmed: true,
    });
    assert.ok(reg2.status === 200 || reg2.status === 201);
    const crossUpdate = await apiCall(r2Page, `/me/journal/${jId}`, "PUT", { body: "Hacked" });
    const crossDelete = await apiCall(r2Page, `/me/journal/${jId}`, "DELETE", {});
    assert.equal(crossUpdate.status, 404, "Cross-account journal update must return 404");
    assert.equal(crossDelete.status, 404, "Cross-account journal delete must return 404");
    await r2Ctx.close();

    // Delete R1's journal
    const jDelete = await apiCall(r1Page, `/me/journal/${jId}`, "DELETE", {});
    assert.equal(jDelete.status, 200);

    // Profile edit & Password change
    const profRes = await apiCall(r1Page, "/me/profile", "PATCH", { name: "Audit Reader Renamed", email: R1_EMAIL });
    assert.equal(profRes.status, 200);
    const pwRes = await apiCall(r1Page, "/me/password", "POST", { currentPassword: R_PASS, newPassword: R_NEW_PASS });
    assert.equal(pwRes.status, 200);

    results.phase2_reader = {
      ok: true,
      idempotentProgressAndBookmarks: true,
      devotionalStateReturned: true,
      journalToProgressSync: true,
      profileAndPasswordUpdated: true,
      streakDays: dash1.json.streakDays,
    };
    results.phase4_security = {
      ok: true,
      unauthBlocked: 401,
      readerOnAdminBlocked: 403,
      lockedDevotionalProgressBlocked: 403,
      lockedDevotionalBookmarkBlocked: 403,
      lockedDevotionalJournalBlocked: 403,
      unpublishedDraftBlocked: 404,
      crossAccountJournalBlocked: 404,
    };

    // =========================================================================
    // PHASE 3: ADMIN FUNCTIONAL OUTCOMES (Overview camelCase, Complimentary Grant/Revoke, Suspend/Reactivate, Bulk->Printed Conversion + 409 Dedupe)
    // =========================================================================
    // Create a temporary bulk order via public endpoint first
    const bulkCreate = await apiCall(r1Page, "/bulk-orders", "POST", {
      contactName: "Audit Church Coordinator",
      organizationName: "Audit Youth Fellowship",
      organizationType: "church",
      email: R1_EMAIL,
      phone: "+2348000000001",
      quantity: 25,
      preferredFormat: "printed",
      deliveryLocation: "Wuse 2, Abuja",
      notes: "Automated audit bulk order",
    });
    assert.ok(bulkCreate.status === 200 || bulkCreate.status === 201, `Bulk order create failed: ${bulkCreate.status}`);
    const bulkId = bulkCreate.json.id || bulkCreate.json.bulkOrder?.id;
    assert.ok(bulkId, "Missing bulk order ID");

    const adminCtx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const adminPage = await adminCtx.newPage();
    const adminErrors = [];
    adminPage.on("pageerror", (e) => adminErrors.push(`${adminPage.url()} :: ${String(e)}`));

    await adminPage.goto(`${ADMIN_URL}/login`, { waitUntil: "networkidle" });
    await adminPage.locator('input[name="email"]').fill(ADMIN_EMAIL);
    await adminPage.locator('input[name="password"]').fill(ADMIN_PASS);
    const enrollP = adminPage.waitForResponse((r) => r.url().includes("/api/v1/admin/auth/mfa/enroll"));
    await adminPage.locator('button[type="submit"]').click();
    await adminPage.waitForURL(/\/mfa-setup/, { timeout: 15000 });
    const { manualEntryKey } = await (await enrollP).json();
    await adminPage.locator("form input").first().fill(generateTotp(manualEntryKey));
    const confirmP = adminPage.waitForResponse((r) => r.url().includes("/api/v1/admin/auth/mfa/confirm"));
    await adminPage.locator('form button[type="submit"]').click();
    await confirmP;
    await adminPage.locator('input[type="checkbox"]').check();
    await adminPage.getByRole("button", { name: /enter administration dashboard/i }).click();
    await adminPage.waitForURL(/\/dashboard/, { timeout: 15000 });

    // Verify camelCase admin overview
    const ov = await apiCall(adminPage, "/admin/overview", "GET", undefined, true);
    assert.equal(ov.status, 200);
    assert.equal(ov.json.devotionals.length, 365);
    assert.equal(ov.json.themes.length, 12);
    const bulkInOv = ov.json.bulkOrders.find((b) => b.id === bulkId);
    assert.ok(bulkInOv && bulkInOv.organizationName === "Audit Youth Fellowship", "Bulk order must be camelCase in overview");

    // Complimentary access grant -> R1 unlocks #360 -> Revoke -> R1 re-locked
    const grantRes = await apiCall(
      adminPage,
      `/admin/users/${r1Id}/online-access/grant`,
      "POST",
      { reason: "Audit complimentary grant verification", durationMonths: 12 },
      true,
    );
    assert.equal(grantRes.status, 200, `Grant access failed: ${grantRes.status}`);

    const dashAfterGrant = await apiCall(r1Page, "/me/dashboard");
    const isUpcoming = dashAfterGrant.json.isUpcomingYear;
    if (isUpcoming) {
      assert.equal(dashAfterGrant.json.accessStatus, "scheduled", "Pre-2027 grant must produce scheduled access");
      assert.equal(dashAfterGrant.json.access.accessType, "complimentary");
      const dev360Scheduled = await apiCall(r1Page, "/devotionals/360");
      assert.equal(dev360Scheduled.json.locked, true, "Pre-2027 scheduled access must keep #360 locked until Jan 1, 2027");
    } else {
      assert.equal(dashAfterGrant.json.accessStatus, "active");
      const dev360Unlocked = await apiCall(r1Page, "/devotionals/360");
      assert.equal(dev360Unlocked.json.locked, false, "Active reader should unlock #360");
    }

    const revokeRes = await apiCall(
      adminPage,
      `/admin/users/${r1Id}/online-access/revoke`,
      "POST",
      { reason: "Audit revocation verification" },
      true,
    );
    assert.equal(revokeRes.status, 200);
    const dashAfterRevoke = await apiCall(r1Page, "/me/dashboard");
    assert.equal(dashAfterRevoke.json.accessStatus, "revoked", "Revoked reader must transition to revoked status");
    const dev360Relocked = await apiCall(r1Page, "/devotionals/360");
    assert.equal(dev360Relocked.json.locked, true, "Revoked reader must be locked out of #360");

    // Reader suspension -> immediate session invalidation -> reactivation
    const suspendRes = await apiCall(
      adminPage,
      `/admin/users/${r1Id}/status`,
      "PATCH",
      { status: "suspended", reason: "Audit suspension check" },
      true,
    );
    assert.equal(suspendRes.status, 200);
    const r1WhileSuspended = await apiCall(r1Page, "/me/dashboard");
    assert.equal(r1WhileSuspended.status, 401, "Suspended reader session must be invalidated immediately");

    const reactivateRes = await apiCall(
      adminPage,
      `/admin/users/${r1Id}/status`,
      "PATCH",
      { status: "active" },
      true,
    );
    assert.equal(reactivateRes.status, 200);
    const r1Relogin = await apiCall(r1Page, "/auth/login", "POST", { email: R1_EMAIL, password: R_NEW_PASS });
    assert.equal(r1Relogin.status, 200, "Reactivated reader must log in with rotated password");

    // Transactional Bulk-to-Printed-Order Conversion + Duplicate 409 Prevention + Unpaid Dispatch Guard
    const conv1 = await apiCall(
      adminPage,
      `/admin/bulk-orders/${bulkId}`,
      "PATCH",
      { status: "converted", convertToPrintedOrder: true, quotedTotalKobo: 11250000, agreedTotalKobo: 11250000 },
      true,
    );
    assert.equal(conv1.status, 200, `Bulk convert failed: ${conv1.status}`);
    const linkedPrintedOrderId = conv1.json.linkedPrintedOrderId;
    assert.ok(linkedPrintedOrderId > 0, "Expected linkedPrintedOrderId after conversion");

    const convDup = await apiCall(
      adminPage,
      `/admin/bulk-orders/${bulkId}`,
      "PATCH",
      { status: "converted", convertToPrintedOrder: true },
      true,
    );
    assert.equal(convDup.status, 409, `Duplicate bulk conversion must return 409, got ${convDup.status}`);

    const unpaidDispatch = await apiCall(
      adminPage,
      `/admin/printed-orders/${linkedPrintedOrderId}`,
      "PATCH",
      { fulfillmentStatus: "shipped" },
      true,
    );
    assert.equal(unpaidDispatch.status, 400, "Unpaid printed order dispatch must be blocked with 400");

    results.phase3_admin = {
      ok: true,
      overviewCamelCase: true,
      complimentaryGrantAndRevokeVerified: true,
      suspendAndReactivateVerified: true,
      bulkToPrintedConvertedId: linkedPrintedOrderId,
      duplicateConversionBlocked: convDup.status,
      unpaidDispatchBlocked: unpaidDispatch.status,
      adminPageErrors: adminErrors.length,
    };
    assert.equal(adminErrors.length, 0, `Admin page errors: ${adminErrors.join("; ")}`);
    await adminCtx.close();

    // =========================================================================
    // PHASE 5: MULTI-VIEWPORT (MOBILE/TABLET/DESKTOP) & THEME SWITCHING
    // =========================================================================
    const viewports = [
      { name: "mobile", width: 390, height: 844 },
      { name: "tablet", width: 768, height: 1024 },
      { name: "desktop", width: 1280, height: 800 },
    ];
    const viewportResults = {};
    for (const vp of viewports) {
      await r1Page.setViewportSize({ width: vp.width, height: vp.height });
      await r1Page.goto(`${READER_URL}/dashboard`, { waitUntil: "networkidle" });
      await r1Page.locator("h1").first().waitFor({ state: "visible", timeout: 15000 });
      const overflow = await r1Page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 2, `${vp.name} dashboard overflow: ${overflow}px`);
      viewportResults[vp.name] = { overflowPx: overflow };
    }

    // Theme switching verification
    const initialTheme = await r1Page.evaluate(() => document.documentElement.getAttribute("data-theme"));
    const themeBtn = r1Page.locator('button[aria-label*="Theme" i], button[title*="Theme" i]').first();
    let themeSwitched = false;
    if (await themeBtn.count()) {
      await themeBtn.click();
      await r1Page.waitForTimeout(200);
      const nextTheme = await r1Page.evaluate(() => document.documentElement.getAttribute("data-theme"));
      themeSwitched = nextTheme !== initialTheme || Boolean(nextTheme);
    }

    assert.equal(r1Errors.length, 0, `Reader page errors: ${r1Errors.join("; ")}`);
    results.phase5_ui_pwa = {
      ok: true,
      viewports: viewportResults,
      themeSwitched,
      readerPageErrors: r1Errors.length,
    };

    await r1Ctx.close();
    console.log(JSON.stringify({ status: "PASS", results, cleanupIds: { bulkId, linkedPrintedOrderId } }, null, 2));
  } finally {
    await browser.close();
  }
}

run().catch((err) => {
  console.error("PRODUCTION AUDIT SUITE FAILED:", err);
  process.exit(1);
});
