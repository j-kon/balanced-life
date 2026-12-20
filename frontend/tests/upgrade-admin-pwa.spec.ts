import { test, expect } from "@playwright/test";

const ADMIN_URL = "http://127.0.0.1:5174";

const MOCK_ADMIN = {
  id: 1,
  name: "Portal Owner",
  email: "owner@cossyteens.com",
  role: "owner",
  status: "active",
  mfaEnabled: false,
  mfaVerified: true,
  permissions: [
    "overview.read",
    "payments.read",
    "payments.write",
    "digital_orders.read",
    "digital_orders.write",
    "printed_orders.read",
    "printed_orders.write",
    "readers.read",
    "readers.write",
    "devotionals.read",
    "devotionals.write",
    "bulk_orders.read",
    "notifications.read",
    "settings.read",
    "settings.write",
    "audit.read",
  ],
  createdAt: "2026-11-01T00:00:00.000Z",
};

const MOCK_PENDING_PAYMENTS = [
  {
    id: 301,
    paymentReference: "BLT-DIG-20261217-NG01",
    orderKind: "digital_edition",
    paymentCountry: "NG",
    paymentChannel: "online_access_guest",
    bankAccountId: 1,
    bankAccount: {
      id: 1,
      bankName: "Access Bank",
      accountName: "Cossy Teens Consult Enterprises",
      accountNumber: "1996043204",
      currency: "NGN",
      country: "NG",
    },
    customerName: "Chisom Okafor",
    customerEmail: "chisom.okafor@example.org",
    expectedAmountKobo: 350000,
    submittedAmountKobo: 350000,
    verifiedAmountKobo: null,
    currency: "NGN",
    status: "submitted",
    transactionReference: "",
    submittedAt: "2026-12-17T08:00:00.000Z",
    verifiedAt: null,
    createdAt: "2026-12-17T08:00:00.000Z",
  },
  {
    id: 302,
    paymentReference: "BLT-DIG-20261217-US02",
    orderKind: "digital_edition",
    paymentCountry: "US",
    paymentChannel: "online_access_guest",
    bankAccountId: 2,
    bankAccount: {
      id: 2,
      bankName: "Access Bank",
      accountName: "Cossy Teens Consult",
      accountNumber: "2002256283",
      currency: "USD",
      country: "US",
    },
    customerName: "David Mensah",
    customerEmail: "david.mensah@example.org",
    expectedAmountKobo: 500,
    submittedAmountKobo: 500,
    verifiedAmountKobo: null,
    currency: "USD",
    status: "submitted",
    transactionReference: "",
    submittedAt: "2026-12-17T08:15:00.000Z",
    verifiedAt: null,
    createdAt: "2026-12-17T08:15:00.000Z",
  },
];

async function mockAdminApis(
  page: import("@playwright/test").Page,
  pendingState: Array<Record<string, unknown>>,
) {
  await page.route("**/api/v1/admin/**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/v1", "");

    if (path === "/admin/auth/me") {
      await route.fulfill({
        json: {
          admin: MOCK_ADMIN,
          mfaEnrollmentRequired: false,
          mfaChallengeRequired: false,
          unusedRecoveryCodesCount: 0,
          idleTimeoutMinutes: 60,
        },
      });
      return;
    }

    if (path === "/admin/overview") {
      await route.fulfill({
        json: {
          metrics: {
            readers: 42,
            totalRegisteredReaders: 42,
            activeOnlineReaders: 18,
            paidOnlineReaders: 15,
            complimentaryOnlineReaders: 3,
            activeMemberships: 0,
            paidMemberships: 0,
            complimentaryMemberships: 0,
            expiredMemberships: 0,
            digitalEditionsSold: 15,
            pendingDigitalPurchases: pendingState.length,
            paymentsAwaitingVerification: pendingState.length,
            paymentsVerifiedToday: 3,
            verifiedRevenueByCurrency: {
              NGN: 5250000,
              USD: 1500,
              GBP: 800,
            },
            pendingPrintedOrders: 2,
            ordersAwaitingDelivery: 1,
            deliveredOrders: 4,
            printedOrdersTotal: 7,
            published: 365,
            drafts: 0,
            approvedReadings: 365,
            needsRevisionReadings: 0,
            completions: 120,
            bookmarks: 40,
            subscriptionRevenueKobo: 0,
            digitalRevenueKobo: 5250000,
            verifiedRevenueKobo: 5250000,
            openInquiries: 0,
            bulkOrderInquiries: 0,
            openBulkOrders: 0,
          },
          pendingPayments: pendingState,
          recentPaymentActivity: pendingState,
          users: [],
          devotionals: [],
          themes: [],
          plans: [],
          payments: [],
          digitalPurchases: [],
          printedOrders: [],
          bulkOrders: [],
          inquiries: [],
          engagement: [],
          audit: [],
          operationalAlerts: [],
          settings: {
            siteTitle: "The Balanced Life Devotional",
            organizationName: "Cossy Teens Consult Enterprises",
            bankTransferEnabled: true,
            digitalEditionPriceKobo: 350000,
            digitalPriceUsdCents: 500,
            digitalPriceGbpPence: 400,
            whatsappSupportNumber: "+2349055002143",
            whatsappSupportDisplay: "0905 500 2143",
          },
          paymentsConfig: { configured: true, provider: "bank_transfer" },
        },
      });
      return;
    }

    if (path === "/admin/ownership-transfer") {
      await route.fulfill({ json: { transfer: null } });
      return;
    }

    if (path === "/admin/staff") {
      await route.fulfill({
        json: {
          staff: [
            {
              id: 1,
              name: "Portal Owner",
              email: "owner@cossyteens.com",
              role: "owner",
              status: "active",
              mfaEnabled: false,
              activeSessionsCount: 1,
            },
            {
              id: 2,
              name: "Grace Finance",
              email: "finance@cossyteens.com",
              role: "finance_manager",
              status: "active",
              mfaEnabled: false,
              activeSessionsCount: 1,
            },
          ],
          invitations: [],
          ownershipTransfer: null,
        },
      });
      return;
    }

    if (path.endsWith("/verify") && req.method() === "POST") {
      const id = Number(path.split("/")[3]);
      const idx = pendingState.findIndex((p) => Number(p.id) === id);
      if (idx >= 0) pendingState.splice(idx, 1);
      await route.fulfill({
        json: {
          replayed: false,
          accountCreated: true,
          isRenewal: false,
          payment: { id, receiptNumber: "BLR-20261217-000301" },
        },
      });
      return;
    }

    if (path === "/admin/me/push-devices") {
      await route.fulfill({
        json: {
          webPush: { configured: true, publicKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U" },
          queueStats: { pending: 0, sent24h: 4, failed24h: 0 },
          devices: [
            {
              id: 11,
              endpoint: "https://fcm.googleapis.com/fcm/send/mock-device-1",
              deviceLabel: "iPhone Safari PWA",
              paymentAlertsEnabled: true,
              soundEnabled: true,
              vibrationEnabled: true,
              status: "active",
              lastSuccessAt: "2026-12-17T08:15:00.000Z",
              createdAt: "2026-12-16T08:00:00.000Z",
            },
          ],
        },
      });
      return;
    }

    if (path === "/admin/me/push-preferences" && req.method() === "PATCH") {
      await route.fulfill({ json: { ok: true } });
      return;
    }

    if (path === "/admin/me/push-test" && req.method() === "POST") {
      await route.fulfill({
        json: {
          ok: true,
          configured: true,
          targetedDevices: 1,
          sent: 1,
          retried: 0,
          failed: 0,
          expired: 0,
          message: "Test notification delivered to 1 device.",
        },
      });
      return;
    }

    if (path === "/admin/me/notifications") {
      await route.fulfill({
        json: {
          unreadCount: pendingState.length,
          items: pendingState.map((p, idx) => ({
            id: 700 + idx,
            category: "payment_request",
            title: "New payment awaiting verification",
            body: `Online Access (${String(p.paymentCountry)}) request ${String(p.paymentReference)} is awaiting bank verification.`,
            actionUrl: `/payments?ref=${encodeURIComponent(String(p.paymentReference))}`,
            entityType: "bank_transfer_payment",
            entityId: String(p.id),
            readAt: null,
            createdAt: String(p.createdAt || "2026-12-17T08:00:00.000Z"),
          })),
        },
      });
      return;
    }

    if (path === "/admin/me/notifications/read" && req.method() === "POST") {
      await route.fulfill({ json: { ok: true } });
      return;
    }

    if (path === "/admin/auth/sessions") {
      await route.fulfill({ json: { sessions: [] } });
      return;
    }

    if (path === "/admin/activity") {
      await route.fulfill({ json: { items: [], total: 0, page: 1, totalPages: 1, entityTypes: [] } });
      return;
    }

    await route.fulfill({ json: {} });
  });
}

test.describe("Admin Mobile-First Redesign, Pending Queue, Team Management & PWA Security", () => {
  test("Admin PWA manifest, icons, headers and service worker security invariants (never cache API/PII)", async ({
    request,
  }) => {
    const manifestRes = await request.get(`${ADMIN_URL}/manifest.webmanifest`);
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as Record<string, unknown>;
    expect(manifest.name).toBe("Balanced Life Admin");
    expect(manifest.short_name).toBe("BL Admin");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/dashboard");
    expect(Array.isArray(manifest.icons)).toBe(true);
    expect((manifest.icons as Array<unknown>).length).toBeGreaterThanOrEqual(2);

    const icon192 = await request.get(`${ADMIN_URL}/icon-192.png`);
    expect(icon192.status()).toBe(200);
    const icon512 = await request.get(`${ADMIN_URL}/icon-512.png`);
    expect(icon512.status()).toBe(200);

    const swRes = await request.get(`${ADMIN_URL}/sw.js`);
    expect(swRes.status()).toBe(200);
    const swText = await swRes.text();
    // Verify service worker explicitly bypasses /api/* and never caches authenticated responses or queues offline mutations
    expect(swText).toContain('url.pathname.startsWith("/api/")');
    expect(swText).toContain("balanced-admin-public-v3");
    expect(swText).toContain("PUBLIC_STATIC_ASSETS");
    expect(swText).toContain("ADMIN_PUSH_RECEIVED");
    expect(swText).toContain("ADMIN_NOTIFICATION_NAVIGATE");
    expect(swText).toContain("renotify: true");
    expect(swText).toContain("admin-payment-");
    expect(swText).toContain("!payload.silent");
    expect(swText).not.toContain("BackgroundSync");
    expect(swText).toContain("c.put");
  });

  for (const width of [320, 375, 390, 430, 768, 1280]) {
    test(`Admin Dashboard, Pending Payments Queue & Team Management have zero horizontal overflow at ${width}px`, async ({
      browser,
    }) => {
      const ctx = await browser.newContext({
        viewport: { width, height: 844 },
        serviceWorkers: "block",
      });
      const page = await ctx.newPage();
      const pendingState = structuredClone(MOCK_PENDING_PAYMENTS) as Array<Record<string, unknown>>;
      await mockAdminApis(page, pendingState);

      await page.goto(`${ADMIN_URL}/dashboard`);
      await expect(page.getByTestId("admin-pending-payments")).toBeVisible();
      await expect(page.getByTestId("revenue-by-currency-panel")).toBeVisible();
      await expect(page.getByText("₦52,500").first()).toBeVisible();
      await expect(page.getByText("$15.00").first()).toBeVisible();
      await expect(page.getByText("£8.00").first()).toBeVisible();

      // Check zero horizontal overflow in light mode
      const lightOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(lightOverflow).toBe(false);

      // Toggle dark mode and verify data-theme + zero overflow
      await page.getByRole("button", { name: /Switch theme/i }).click();
      await expect(page.locator("html")).toHaveAttribute("data-theme", /^(dark|light)$/);

      if (width <= 900) {
        const bottomNav = page.getByTestId("admin-mobile-bottom-nav");
        await expect(bottomNav).toBeVisible();
        await expect(bottomNav.getByRole("button", { name: /Home/i })).toBeVisible();
        await expect(bottomNav.getByRole("button", { name: /Payments/i })).toBeVisible();
        await expect(bottomNav.getByRole("button", { name: /Readers/i })).toBeVisible();
        await expect(bottomNav.getByRole("button", { name: /Orders/i })).toBeVisible();
        await expect(bottomNav.getByRole("button", { name: /More/i })).toBeVisible();

        // Open More sheet and navigate to Team Management
        await bottomNav.getByRole("button", { name: /More/i }).click();
        await expect(page.getByRole("dialog", { name: /More administration sections/i })).toBeVisible();
        await page.getByRole("button", { name: /Team Management/i }).click();
      } else {
        await page.goto(`${ADMIN_URL}/team`);
      }

      await expect(page.getByTestId("ownership-transfer-section")).toBeVisible();
      await expect(page.getByText("finance@cossyteens.com").first()).toBeVisible();

      const teamOverflow = await page.evaluate(
        () => document.documentElement.scrollWidth > window.innerWidth + 1,
      );
      expect(teamOverflow).toBe(false);

      await ctx.close();
    });
  }

  test("Pending Payments search, one-tap verification, and strict offline payment approval block", async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: "block",
    });
    const page = await ctx.newPage();
    const pendingState = structuredClone(MOCK_PENDING_PAYMENTS) as Array<Record<string, unknown>>;
    await mockAdminApis(page, pendingState);

    await page.goto(`${ADMIN_URL}/dashboard`);
    const queue = page.getByTestId("admin-pending-payments");
    await expect(queue.getByTestId("pending-payment-card-BLT-DIG-20261217-NG01")).toBeVisible();
    await expect(queue.getByTestId("pending-payment-card-BLT-DIG-20261217-US02")).toBeVisible();

    // Search filters by reference or customer email
    await queue.getByPlaceholder(/Search email or payment ref/i).fill("david.mensah");
    await expect(queue.getByTestId("pending-payment-card-BLT-DIG-20261217-US02")).toBeVisible();
    await expect(queue.getByTestId("pending-payment-card-BLT-DIG-20261217-NG01")).toHaveCount(0);
    await queue.getByPlaceholder(/Search email or payment ref/i).fill("");

    // Offline mode MUST disable payment approval buttons and show offline alert
    await ctx.setOffline(true);
    await page.evaluate(() => window.dispatchEvent(new Event("offline")));
    await expect(page.getByTestId("admin-offline-banner")).toBeVisible();
    const ngCard = queue.getByTestId("pending-payment-card-BLT-DIG-20261217-NG01");
    await expect(ngCard.getByRole("button", { name: /Verify & Activate/i })).toBeDisabled();

    // Reconnect -> verify payment cleanly with auto-populated details
    await ctx.setOffline(false);
    await page.evaluate(() => window.dispatchEvent(new Event("online")));
    await expect(page.getByTestId("admin-offline-banner")).toHaveCount(0);

    await ngCard.getByRole("button", { name: /Verify & Activate/i }).click();
    await expect(ngCard.getByText(/Auto-filled:/i)).toBeVisible();
    await ngCard.getByPlaceholder(/Enter bank alert/i).fill("ACCESS-REF-20261217-01");
    await ngCard.locator('input[type="checkbox"]').check();
    await ngCard.getByRole("button", { name: /Confirm Payment & Activate Access/i }).click();
    await expect(queue.getByTestId("pending-payment-card-BLT-DIG-20261217-NG01")).toHaveCount(0);

    await ctx.close();
  });

  test("Manual reconciliation payment displays discrepancy warning and blocks normal Verify & Activate", async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: "block",
    });
    const page = await ctx.newPage();
    const pendingState = [
      {
        id: 299,
        paymentReference: "BLT-DIG-20261217-MREC",
        orderKind: "digital_edition",
        paymentCountry: "NG",
        paymentChannel: "online_access_guest",
        bankAccountId: 4,
        customerName: "Manual Rec Tester",
        customerEmail: "manual.rec@example.com",
        expectedAmountKobo: 450000,
        submittedAmountKobo: 100,
        currency: "NGN",
        status: "manual_reconciliation",
        currentConfiguredPriceKobo: 450000,
        amountDiscrepancy: {
          hasDiscrepancy: true,
          kind: "unverified_manual_reconciliation",
          summary:
            "Unverifiable historical payment terms — customer claimed ₦1 vs authoritative price ₦4,500. Normal access activation is blocked; manual reconciliation required.",
          expectedAmountKobo: 450000,
          claimedAmountKobo: 100,
          currentConfiguredPriceKobo: 450000,
        },
        submittedAt: "2026-12-17T10:00:00.000Z",
        createdAt: "2026-12-17T10:00:00.000Z",
        bankAccount: {
          id: 4,
          bankName: "Access Bank",
          accountName: "Cossy Teens Consult Enterprises",
          accountNumber: "1996043204",
        },
      },
    ];
    await mockAdminApis(page, pendingState);

    await page.goto(`${ADMIN_URL}/dashboard`);
    const queue = page.getByTestId("admin-pending-payments");
    const recCard = queue.getByTestId("pending-payment-card-BLT-DIG-20261217-MREC");
    await expect(recCard).toBeVisible();
    await expect(recCard.getByTestId("payment-discrepancy-BLT-DIG-20261217-MREC")).toBeVisible();
    await expect(recCard.getByText(/Normal Activation Blocked/i)).toBeVisible();
    await expect(recCard.getByRole("button", { name: /Verify & Activate/i })).toHaveCount(0);
    await expect(recCard.getByRole("button", { name: /Clarify/i })).toBeVisible();
    await expect(recCard.getByRole("button", { name: /Reject/i })).toBeVisible();

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);
    await ctx.close();
  });

  test("Notification bell, dashboard pending badge, ?ref= deep-link, auth preservation, and mobile push alert controls", async ({
    browser,
  }) => {
    // 1. Unauthenticated deep-link from a push notification preserves ?next=/payments?ref=... and returns after login
    const unauthCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: "block",
    });
    const unauthPage = await unauthCtx.newPage();
    let loggedIn = false;
    const pendingForAuth = structuredClone(MOCK_PENDING_PAYMENTS) as Array<Record<string, unknown>>;
    await unauthPage.route("**/api/v1/admin/**", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname.replace("/api/v1", "");
      if (path === "/admin/auth/me") {
        await route.fulfill({
          json: {
            admin: loggedIn ? MOCK_ADMIN : null,
            mfaEnrollmentRequired: false,
            mfaChallengeRequired: false,
            unusedRecoveryCodesCount: 0,
            idleTimeoutMinutes: 60,
          },
        });
        return;
      }
      if (path === "/admin/auth/login" && req.method() === "POST") {
        loggedIn = true;
        await route.fulfill({ json: { admin: MOCK_ADMIN, nextStep: "dashboard" } });
        return;
      }
      if (path === "/admin/overview") {
        await route.fulfill({
          json: {
            metrics: {
              readers: 42,
              activeOnlineReaders: 18,
              activeMemberships: 0,
              digitalEditionsSold: 15,
              pendingDigitalPurchases: pendingForAuth.length,
              paymentsAwaitingVerification: pendingForAuth.length,
              paymentsVerifiedToday: 3,
              verifiedRevenueByCurrency: { NGN: 5250000, USD: 1500, GBP: 800 },
              published: 365,
              drafts: 0,
              approvedReadings: 365,
              needsRevisionReadings: 0,
              completions: 120,
              bookmarks: 40,
              subscriptionRevenueKobo: 0,
              digitalRevenueKobo: 5250000,
              verifiedRevenueKobo: 5250000,
              openInquiries: 0,
              bulkOrderInquiries: 0,
              openBulkOrders: 0,
            },
            pendingPayments: pendingForAuth,
            recentPaymentActivity: pendingForAuth,
            users: [],
            devotionals: [],
            themes: [],
            plans: [],
            payments: [],
            digitalPurchases: [],
            printedOrders: [],
            bulkOrders: [],
            inquiries: [],
            engagement: [],
            audit: [],
            operationalAlerts: [],
            settings: {
              siteTitle: "The Balanced Life Devotional",
              organizationName: "Cossy Teens Consult Enterprises",
              bankTransferEnabled: true,
            },
            paymentsConfig: { configured: true, provider: "bank_transfer" },
          },
        });
        return;
      }
      if (path === "/admin/me/notifications") {
        await route.fulfill({ json: { unreadCount: 0, items: [] } });
        return;
      }
      await route.fulfill({ json: {} });
    });

    await unauthPage.goto(`${ADMIN_URL}/payments?ref=BLT-DIG-20261217-US02`);
    await expect(unauthPage).toHaveURL(/\/login\?next=%2Fpayments%3Fref%3DBLT-DIG-20261217-US02/);
    await unauthPage.locator('input[name="email"]').fill("owner@cossyteens.com");
    await unauthPage.locator('input[name="password"]').fill("Admin-Strong-Pass-2027!");
    await unauthPage.getByRole("button", { name: /^Sign In$/i }).click();
    await expect(unauthPage).toHaveURL(/\/payments\?ref=BLT-DIG-20261217-US02/);
    const highlightedUsCard = unauthPage.getByTestId("pending-payment-card-BLT-DIG-20261217-US02");
    await expect(highlightedUsCard).toBeVisible();
    await expect(highlightedUsCard).toHaveAttribute("data-highlighted", "true");
    await unauthCtx.close();

    // 2. Authenticated Dashboard pending badge, Notification Bell unread count & popover, and Activity push controls
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      serviceWorkers: "block",
    });
    const page = await ctx.newPage();
    const pendingState = structuredClone(MOCK_PENDING_PAYMENTS) as Array<Record<string, unknown>>;
    await mockAdminApis(page, pendingState);

    await page.goto(`${ADMIN_URL}/dashboard`);
    await expect(page.getByTestId("dashboard-pending-payment-badge")).toBeVisible();
    await expect(page.getByTestId("dashboard-pending-payment-count")).toContainText("2 pending payments");

    const bell = page.getByTestId("admin-notification-bell");
    await expect(bell).toBeVisible();
    await expect(page.getByTestId("admin-notification-bell-badge")).toHaveText("2");

    await bell.click();
    const popover = page.getByTestId("admin-notification-popover");
    await expect(popover).toBeVisible();
    await popover.getByText(/BLT-DIG-20261217-NG01/i).first().click();
    await expect(page).toHaveURL(/\/payments\?ref=BLT-DIG-20261217-NG01/);
    const highlightedNgCard = page.getByTestId("pending-payment-card-BLT-DIG-20261217-NG01");
    await expect(highlightedNgCard).toBeVisible();
    await expect(highlightedNgCard).toHaveAttribute("data-highlighted", "true");

    // 3. Activity & Security push controls: current device status, sound/vibration toggles, Test Notification, iPhone/Android guides
    await page.goto(`${ADMIN_URL}/activity`);
    await expect(page.getByTestId("admin-pwa-settings-card")).toBeVisible();
    await expect(page.getByTestId("push-current-device-status")).toBeVisible();
    await expect(page.getByTestId("push-install-guide-cards")).toBeVisible();
    await expect(page.getByText(/iPhone Setup/i)).toBeVisible();
    await expect(page.getByText(/Android Setup/i)).toBeVisible();

    await page.getByTestId("push-sound-toggle").uncheck();
    await expect(page.getByTestId("push-sound-toggle")).not.toBeChecked();
    await page.getByTestId("push-vibration-toggle").uncheck();
    await expect(page.getByTestId("push-vibration-toggle")).not.toBeChecked();

    await page.getByTestId("push-test-button").click();
    await expect(page.getByTestId("push-test-result")).toContainText(/Test notification delivered to 1 device/i);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(overflow).toBe(false);
    await ctx.close();
  });

  test("Admin Service Worker executes foreground, background/closed-app push, consecutive unique tags, and notificationclick navigation", async ({
    request,
  }) => {
    const swRes = await request.get(`${ADMIN_URL}/sw.js`);
    expect(swRes.status()).toBe(200);
    const swCode = await swRes.text();

    // Execute admin/public/sw.js in an isolated simulated ServiceWorkerGlobalScope
    const listeners = new Map<string, (event: unknown) => void>();
    const shownNotifications: Array<{ title: string; options: Record<string, unknown> }> = [];
    const openedWindows: string[] = [];
    const clientMessages: Array<unknown> = [];
    const navigatedUrls: string[] = [];
    let openClients: Array<{
      url: string;
      focus: () => Promise<void>;
      navigate: (u: string) => Promise<void>;
      postMessage: (m: unknown) => void;
    }> = [];

    const mockSelf = {
      location: { origin: "https://balanced-life-admin.pages.dev" },
      registration: {
        active: true,
        showNotification: async (title: string, options: Record<string, unknown>) => {
          // Enforce real W3C Notification spec invariant: silent + vibrate throws TypeError in browsers
          if (options.silent === true && options.vibrate !== undefined) {
            throw new TypeError("Silent notifications must not specify vibration patterns");
          }
          shownNotifications.push({ title, options });
        },
      },
      clients: {
        claim: async () => {},
        matchAll: async () => openClients,
        openWindow: async (url: string) => {
          openedWindows.push(url);
          return null;
        },
      },
      skipWaiting: async () => {},
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.set(type, fn);
      },
    };

    const runSw = new Function("self", "caches", "fetch", "Response", "URL", swCode);
    runSw(mockSelf, {}, async () => ({ ok: true }), Response, URL);

    const pushHandler = listeners.get("push");
    const clickHandler = listeners.get("notificationclick");
    expect(typeof pushHandler).toBe("function");
    expect(typeof clickHandler).toBe("function");

    const dispatchPush = async (dataObj: Record<string, unknown>) => {
      let pending: Promise<unknown> = Promise.resolve();
      pushHandler!({
        data: { json: () => dataObj },
        waitUntil: (p: Promise<unknown>) => {
          pending = p;
        },
      });
      await pending;
    };

    const dispatchClick = async (actionUrl: string) => {
      let pending: Promise<unknown> = Promise.resolve();
      let closed = false;
      clickHandler!({
        notification: {
          close: () => {
            closed = true;
          },
          data: { actionUrl },
        },
        waitUntil: (p: Promise<unknown>) => {
          pending = p;
        },
      });
      await pending;
      return closed;
    };

    // 1. Closed-app / background push (0 open clients) across ALL FOUR (soundEnabled, vibrationEnabled) combinations
    //    Verifies unique tags + W3C Notification spec compliance (silent notifications NEVER include vibrate).
    openClients = [];
    // Combo 1: sound ON, vibration ON -> silent: false, vibrate: [180, 90, 180]
    await dispatchPush({
      title: "New Payment Awaiting Verification",
      body: "A Nigeria (NGN) Online Access bank transfer request is awaiting verification.",
      actionUrl: "/payments?ref=BLT-DIG-20261220-AA11",
      tag: "admin-payment-901",
      soundEnabled: true,
      vibrationEnabled: true,
      vibrate: [180, 90, 180],
      silent: false,
    });
    // Combo 2: sound ON, vibration OFF -> silent: false, vibrate: undefined
    await dispatchPush({
      title: "New Payment Awaiting Verification",
      body: "A United States (USD) Online Access bank transfer request is awaiting verification.",
      actionUrl: "/payments?ref=BLT-DIG-20261220-BB22",
      tag: "admin-payment-902",
      soundEnabled: true,
      vibrationEnabled: false,
      vibrate: [],
      silent: false,
    });
    // Combo 3: sound OFF, vibration ON (even with raw vibrate array in payload!) -> silent: true, vibrate MUST be omitted (no TypeError!)
    await dispatchPush({
      title: "New Payment Awaiting Verification",
      body: "A United Kingdom (GBP) Online Access bank transfer request is awaiting verification.",
      actionUrl: "/payments?ref=BLT-DIG-20261220-CC33",
      tag: "admin-payment-903",
      soundEnabled: false,
      vibrationEnabled: true,
      vibrate: [180, 90, 180],
      silent: true,
    });
    // Combo 4: sound OFF, vibration OFF -> silent: true, vibrate: undefined
    await dispatchPush({
      title: "New Payment Awaiting Verification",
      body: "A Nigeria (NGN) Online Access bank transfer request is awaiting verification.",
      actionUrl: "/payments?ref=BLT-DIG-20261220-DD44",
      tag: "admin-payment-904",
      soundEnabled: false,
      vibrationEnabled: false,
      vibrate: [],
      silent: true,
    });
    expect(shownNotifications.length).toBe(4);
    expect(shownNotifications[0].options.tag).toBe("admin-payment-901");
    expect(shownNotifications[0].options.silent).toBe(false);
    expect(shownNotifications[0].options.vibrate).toEqual([180, 90, 180]);

    expect(shownNotifications[1].options.tag).toBe("admin-payment-902");
    expect(shownNotifications[1].options.silent).toBe(false);
    expect(shownNotifications[1].options.vibrate).toBeUndefined();

    expect(shownNotifications[2].options.tag).toBe("admin-payment-903");
    expect(shownNotifications[2].options.silent).toBe(true);
    expect(shownNotifications[2].options.vibrate).toBeUndefined();

    expect(shownNotifications[3].options.tag).toBe("admin-payment-904");
    expect(shownNotifications[3].options.silent).toBe(true);
    expect(shownNotifications[3].options.vibrate).toBeUndefined();

    // Tapping notification while app is closed -> opens /payments?ref=...
    const closed1 = await dispatchClick("/payments?ref=BLT-DIG-20261220-AA11");
    expect(closed1).toBe(true);
    expect(openedWindows).toEqual(["/payments?ref=BLT-DIG-20261220-AA11"]);

    // Malicious external actionUrl is sanitized back to /payments
    await dispatchClick("https://evil.example/steal");
    expect(openedWindows[1]).toBe("/payments");

    // 2. Foreground push (open admin window client) -> broadcasts ADMIN_PUSH_RECEIVED + focuses/navigates on click
    let focused = false;
    openClients = [
      {
        url: "https://balanced-life-admin.pages.dev/dashboard",
        focus: async () => {
          focused = true;
        },
        navigate: async (u: string) => {
          navigatedUrls.push(u);
        },
        postMessage: (m: unknown) => {
          clientMessages.push(m);
        },
      },
    ];
    await dispatchPush({
      title: "New Payment Awaiting Verification",
      body: "A United Kingdom (GBP) Online Access bank transfer request is awaiting verification.",
      actionUrl: "/payments?ref=BLT-DIG-20261220-CC33",
      tag: "admin-payment-903",
      soundEnabled: true,
      vibrationEnabled: true,
    });
    expect(
      clientMessages.some(
        (m) => (m as { type?: string }).type === "ADMIN_PUSH_RECEIVED",
      ),
    ).toBe(true);

    await dispatchClick("/payments?ref=BLT-DIG-20261220-CC33");
    expect(focused).toBe(true);
    expect(navigatedUrls).toContain("/payments?ref=BLT-DIG-20261220-CC33");
    expect(
      clientMessages.some(
        (m) =>
          (m as { type?: string; actionUrl?: string }).type ===
            "ADMIN_NOTIFICATION_NAVIGATE" &&
          (m as { actionUrl?: string }).actionUrl ===
            "/payments?ref=BLT-DIG-20261220-CC33",
      ),
    ).toBe(true);
  });
});
