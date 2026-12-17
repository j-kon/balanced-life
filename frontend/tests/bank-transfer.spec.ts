import { test, expect } from "@playwright/test";
import { defaultConfig } from "../src/context/AppContext";

const ADMIN_URL = "http://127.0.0.1:5174";

test.describe("Online Access WhatsApp Payment, Admin Payment Settings & Manual Verification E2E", () => {
  test("WhatsApp customer experience, Bulk order bank transfer, Admin Payment Settings, and Manual Payment Verification & Activation", async ({
    browser,
  }) => {
    const ngnAccount = {
      id: 1,
      country: "NG" as const,
      countryName: "Nigeria",
      accountRail: "ng_local" as const,
      accountRailLabel: "Nigerian Local Bank Account",
      bankName: "Access Bank",
      accountName: "Cossy Teens Consult Enterprises",
      accountNumber: "1996043204",
      routingNumber: "",
      sortCode: "",
      accountType: "Nigerian Local Bank Account",
      iban: "",
      swiftBic: "",
      currency: "NGN" as const,
      version: 1,
      isDefault: true,
      enabled: true,
      referenced: false,
      completeForCustomer: true,
      missingFields: [] as string[],
      instructions: "",
      updatedAt: "2026-12-01T09:00:00.000Z",
    };

    const usdAccount = {
      id: 2,
      country: "US" as const,
      countryName: "United States",
      accountRail: "domiciliary" as const,
      accountRailLabel: "Foreign-Currency Domiciliary Account",
      bankName: "Access Bank",
      accountName: "Cossy Teens Consult",
      accountNumber: "2002256283",
      routingNumber: "",
      sortCode: "",
      accountType: "USD Domiciliary Account",
      iban: "",
      swiftBic: "",
      currency: "USD" as const,
      version: 1,
      isDefault: true,
      enabled: true,
      referenced: false,
      completeForCustomer: true,
      missingFields: [] as string[],
      instructions: "Transfer $5.00 (USD) to this Access Bank USD Domiciliary Account.",
      updatedAt: "2026-12-10T09:00:00.000Z",
    };

    const gbpAccount = {
      id: 3,
      country: "GB" as const,
      countryName: "United Kingdom",
      accountRail: "domiciliary" as const,
      accountRailLabel: "Foreign-Currency Domiciliary Account",
      bankName: "Access Bank",
      accountName: "Cossy Teens Consult",
      accountNumber: "2002391667",
      routingNumber: "",
      sortCode: "",
      accountType: "GBP Domiciliary Account",
      iban: "",
      swiftBic: "",
      currency: "GBP" as const,
      version: 1,
      isDefault: true,
      enabled: true,
      referenced: false,
      completeForCustomer: true,
      missingFields: [] as string[],
      instructions: "Transfer £4.00 (GBP) to this Access Bank GBP Domiciliary Account.",
      updatedAt: "2026-12-10T09:00:00.000Z",
    };

    const payments: Array<Record<string, unknown>> = [
      {
        id: 101,
        paymentReference: "BLT-DIG-20261201-E2E101",
        orderKind: "digital_edition",
        bankAccountId: 1,
        bankAccount: ngnAccount,
        customerName: "Adaeze E2E Reader",
        customerEmail: "adaeze.e2e@example.com",
        expectedAmountKobo: 350000,
        submittedAmountKobo: 350000,
        verifiedAmountKobo: null,
        currency: "NGN",
        paymentCountry: "NG",
        paymentChannel: "checkout",
        status: "submitted",
        senderName: "Adaeze E2E Reader",
        senderBank: "GTBank",
        transactionReference: "NIP-E2E-20261201-001",
        confirmedBankTxRef: "",
        transferDate: "2026-12-01T09:05:00.000Z",
        hasReceipt: true,
        receiptFileName: "receipt.png",
        receiptNumber: null,
        adminNotes: "",
        clarificationMessage: "",
        rejectionReason: "",
        verifiedAt: null,
        activatedAt: null,
        createdAt: "2026-12-01T09:00:00.000Z",
      },
    ];

    const readerContext = await browser.newContext({ serviceWorkers: "block" });
    const page = await readerContext.newPage();

    await page.route("**/api/v1/config", async (route) => {
      const json = structuredClone(defaultConfig);
      json.settings = {
        ...json.settings,
        bankTransferEnabled: true,
        digitalEditionPriceKobo: 350000,
        hardcoverPriceKobo: 500000,
      };
      json.onlineAccessPayment = {
        enabled: true,
        defaultCountry: "NG",
        durationMonths: 12,
        whatsappNumber: "+2349055002143",
        whatsappDisplay: "0905 500 2143",
        whatsappDigits: "2349055002143",
        countries: [
          {
            country: "NG",
            countryName: "Nigeria",
            currency: "NGN",
            available: true,
            unavailableReason: "",
            priceMinor: 350000,
            formattedPrice: "₦3,500",
            bankAccount: ngnAccount,
          },
          {
            country: "US",
            countryName: "United States",
            currency: "USD",
            available: true,
            unavailableReason: "",
            priceMinor: 500,
            formattedPrice: "$5.00",
            bankAccount: usdAccount,
          },
          {
            country: "GB",
            countryName: "United Kingdom",
            currency: "GBP",
            available: true,
            unavailableReason: "",
            priceMinor: 400,
            formattedPrice: "£4.00",
            bankAccount: gbpAccount,
          },
        ],
      };
      json.payments = {
        configured: true,
        mode: "live",
        provider: "bank_transfer",
        publicKey: null,
      };
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(json) });
    });

    await page.route("**/api/v1/auth/me", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ user: null }) });
    });

    await page.route("**/api/v1/bank-transfers/config", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          enabled: true,
          bankTransferEnabled: true,
          digitalPriceKobo: 350000,
          printedPriceKobo: 500000,
          accounts: [ngnAccount],
        }),
      });
    });

    await page.route("**/api/v1/bank-transfers/order-status**", async (route) => {
      const url = new URL(route.request().url());
      if (
        url.searchParams.get("orderKind") === "bulk_order" &&
        Number(url.searchParams.get("orderId")) === 77 &&
        url.searchParams.get("token") === "BLK_VALID_E2E_TOKEN"
      ) {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            bulkOrder: {
              id: 77,
              organizationName: "Grace Youth Fellowship",
              contactName: "Pastor Chidi",
              quantity: 25,
              status: "approved",
              quotedTotalKobo: 10000000,
              agreedTotalKobo: 10000000,
              quotationSummary: "25 copies @ ₦4,000 each",
            },
            items: [],
          }),
        });
        return;
      }
      await route.fulfill({ status: 403, json: { error: "Invalid token" } });
    });

    // 1. Customer Online Access WhatsApp flow on /digital-edition (no login required)
    await page.goto("/digital-edition");
    const card = page.getByTestId("online-access-payment-card");
    await expect(card.getByText("1996043204")).toBeVisible();
    await card.getByLabel(/Your email address/i).fill("buyer@example.com");
    await expect(card.getByRole("button", { name: /I've Made Payment/i })).toBeEnabled();

    // 2. Guest Bulk Order Approved Quotation bank transfer flow remains preserved on /bulk-quotation
    await page.goto("/bulk-quotation?bulkOrderId=77&token=BLK_VALID_E2E_TOKEN");
    await expect(page.getByText(/Grace Youth Fellowship/i).first()).toBeVisible();
    await expect(page.getByRole("button", { name: /Show bank details/i })).toBeVisible();

    // 3. Admin Portal: Payment Settings + Streamlined Manual Payment Verification + Existing Pending Reconciliation
    const adminContext = await browser.newContext();
    const adminPage = await adminContext.newPage();

    await adminPage.route("**/api/v1/admin/auth/me", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          admin: {
            id: 1,
            name: "Owner Admin",
            email: "owner@balancedlife.org",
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
              "settings.read",
              "settings.write",
            ],
            createdAt: "2026-11-01T00:00:00.000Z",
          },
          mfaEnrollmentRequired: false,
          mfaChallengeRequired: false,
          unusedRecoveryCodesCount: 5,
          idleTimeoutMinutes: 60,
        }),
      });
    });

    await adminPage.route("**/api/v1/admin/overview", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          metrics: {
            readers: 1,
            activeMemberships: 0,
            paidMemberships: 0,
            complimentaryMemberships: 0,
            expiredMemberships: 0,
            digitalEditionsSold: 0,
            pendingDigitalPurchases: 1,
            published: 0,
            drafts: 0,
            approvedReadings: 0,
            needsRevisionReadings: 0,
            completions: 0,
            bookmarks: 0,
            subscriptionRevenueKobo: 0,
            digitalRevenueKobo: 0,
            verifiedRevenueKobo: 0,
            openInquiries: 0,
            bulkOrderInquiries: 0,
            openBulkOrders: 0,
          },
          users: [],
          devotionals: [],
          themes: [],
          plans: [],
          payments: [],
          digitalPurchases: [],
          onlineAccessRecords: [],
          printedOrders: [],
          bulkOrders: [],
          inquiries: [],
          auditLogs: [],
          settings: {
            siteTitle: "The Balanced Life Devotional",
            organizationName: "Cossy Teens Consult Enterprises",
            bankTransferEnabled: true,
            digitalEditionPriceKobo: 350000,
            digitalPriceUsdCents: 300,
            digitalPriceGbpPence: null,
            whatsappSupportNumber: "+2349055002143",
            whatsappSupportDisplay: "0905 500 2143",
          },
          paymentsConfig: {
            configured: true,
            provider: "bank_transfer",
            mode: "live",
            publicKey: null,
          },
          paymentProvider: { configured: false, mode: "unconfigured" },
          emailProvider: { configured: true },
          adminSession: { idleTimeoutMinutes: 60 },
        }),
      });
    });

    await adminPage.route("**/api/v1/admin/payments", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ digitalPurchases: [], printedOrders: [], legacyPayments: [], items: [] }),
      });
    });

    let settingsState = {
      digitalEditionPriceKobo: 350000,
      digitalPriceUsdCents: 500,
      digitalPriceGbpPence: 400 as number | null,
      digitalAccessDurationMonths: 12,
      whatsappSupportNumber: "+2349055002143",
      whatsappSupportDisplay: "0905 500 2143",
      bankTransferEnabled: true,
      bankTransferInstructions: "",
    };

    await adminPage.route("**/api/v1/admin/payment-settings", async (route) => {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON() as Record<string, unknown>;
        settingsState = { ...settingsState, ...body } as typeof settingsState;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          settings: settingsState,
          accounts: [ngnAccount, usdAccount, gbpAccount],
          customerPreview: {
            enabled: true,
            defaultCountry: "NG",
            durationMonths: 12,
            whatsappNumber: settingsState.whatsappSupportNumber,
            whatsappDisplay: settingsState.whatsappSupportDisplay,
            whatsappDigits: settingsState.whatsappSupportNumber.replace(/\D/g, ""),
            countries: [
              {
                country: "NG",
                countryName: "Nigeria",
                currency: "NGN",
                available: true,
                unavailableReason: "",
                priceMinor: settingsState.digitalEditionPriceKobo,
                formattedPrice: `₦${(settingsState.digitalEditionPriceKobo / 100).toLocaleString("en-NG")}`,
                bankAccount: ngnAccount,
              },
              {
                country: "US",
                countryName: "United States",
                currency: "USD",
                available: true,
                unavailableReason: "",
                priceMinor: settingsState.digitalPriceUsdCents,
                formattedPrice: `$${(settingsState.digitalPriceUsdCents / 100).toFixed(2)}`,
                bankAccount: usdAccount,
              },
              {
                country: "GB",
                countryName: "United Kingdom",
                currency: "GBP",
                available: true,
                unavailableReason: "",
                priceMinor: settingsState.digitalPriceGbpPence,
                formattedPrice: `£${((settingsState.digitalPriceGbpPence || 400) / 100).toFixed(2)}`,
                bankAccount: gbpAccount,
              },
            ],
          },
        }),
      });
    });

    await adminPage.route("**/api/v1/admin/bank-accounts**", async (route) => {
      if (route.request().method() === "PATCH") {
        const patch = route.request().postDataJSON() as Record<string, unknown>;
        if (typeof patch.instructions === "string") usdAccount.instructions = patch.instructions;
        await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ account: usdAccount }) });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ accounts: [ngnAccount, usdAccount, gbpAccount], auditLogs: [] }),
      });
    });

    await adminPage.route("**/api/v1/admin/payments/manual-activate", async (route) => {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      expect(body.customerEmail).toBe("new.whatsapp@example.com");
      expect(body.paymentCountry).toBe("NG");
      expect(body.currency).toBe("NGN");
      expect(body.amountMinor).toBe(350000);
      expect(body.transactionReference).toBe("NIP-WA-E2E-7788");
      const newPay = {
        id: 202,
        paymentReference: "BLT-WA-20261210-E2E202",
        orderKind: "digital_edition",
        bankAccountId: 1,
        bankAccount: ngnAccount,
        customerName: "New WhatsApp Buyer",
        customerEmail: "new.whatsapp@example.com",
        expectedAmountKobo: 350000,
        submittedAmountKobo: 350000,
        verifiedAmountKobo: 350000,
        currency: "NGN",
        paymentCountry: "NG",
        paymentChannel: "whatsapp_manual",
        status: "access_activated",
        senderName: "New WhatsApp Buyer",
        senderBank: "",
        transactionReference: "NIP-WA-E2E-7788",
        confirmedBankTxRef: "NIP-WA-E2E-7788",
        transferDate: "2026-12-10",
        hasReceipt: false,
        receiptFileName: "",
        receiptNumber: "BLR-20261210-000202",
        adminNotes: "",
        createdAt: "2026-12-10T10:00:00.000Z",
      };
      payments.unshift(newPay);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          replayed: false,
          accountCreated: true,
          isRenewal: false,
          payment: newPay,
          user: { id: 99, name: "New WhatsApp Buyer", email: "new.whatsapp@example.com" },
          entitlement: { status: "scheduled", startsAt: "2027-01-01T00:00:00.000Z", expiresAt: "2028-01-01T00:00:00.000Z" },
          emailStatus: "sent",
          emailTemplate: "online_access_account_setup",
          emailError: "",
        }),
      });
    });

    await adminPage.route("**/api/v1/admin/bank-transfers**", async (route) => {
      const url = route.request().url();
      if (url.endsWith("/receipt-file")) {
        await route.fulfill({ json: { fileName: "receipt.png", mimeType: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", sha256: "test-receipt" } });
        return;
      }
      if (url.endsWith("/audit")) {
        await route.fulfill({ json: { events: [] } });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          items: payments,
          counts: {
            pendingReview: payments.filter((p) => p.status === "submitted").length,
            awaitingClarification: 0,
            verifiedTotal: payments.filter((p) => p.status === "access_activated").length,
            rejectedTotal: 0,
            refundedTotal: 0,
          },
          storage: { receiptCount: 0, totalBytes: 0, limitBytes: 150 * 1024 * 1024 },
        }),
      });
    });

    await adminPage.route("**/api/v1/admin/ownership-transfer**", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ transfer: null }) });
    });

    await adminPage.route("**/api/v1/admin/bank-statements**", async (route) => {
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ imports: [], lines: [] }) });
    });

    // Visit Admin Payment Settings and verify all 3 accounts, live preview & account editing
    await adminPage.goto(`${ADMIN_URL}/payment-settings`);
    await expect(adminPage.getByRole("heading", { name: /Payment Settings/i }).first()).toBeVisible();
    await expect(adminPage.getByText("1996043204").first()).toBeVisible();
    await expect(adminPage.getByText("2002256283").first()).toBeVisible();
    await expect(adminPage.getByText("2002391667").first()).toBeVisible();
    await expect(adminPage.getByRole("heading", { name: /Live Customer Payment Preview/i })).toBeVisible();
    await expect(adminPage.getByRole("button", { name: /United States \(\$5\.00\)/i })).toBeVisible();
    await expect(adminPage.getByRole("button", { name: /United Kingdom \(£4\.00\)/i })).toBeVisible();

    // Edit USD domiciliary account instructions without requiring ABA routing number
    await adminPage.locator("tr", { hasText: "2002256283" }).getByRole("button", { name: /^Edit$/i }).click();
    await expect(adminPage.getByLabel(/Account Type \/ Transfer Rail/i)).toHaveValue("domiciliary");
    await adminPage.getByLabel(/Transfer Instructions/i).fill("Updated USD domiciliary transfer note.");
    await adminPage.getByRole("button", { name: /Save Account/i }).click();
    await expect(adminPage.getByRole("button", { name: /Save Account/i })).toHaveCount(0);

    // Visit Admin Payments -> use streamlined Manual Payment Verification & Access Activation
    await adminPage.goto(`${ADMIN_URL}/payments`);
    await expect(adminPage.getByRole("heading", { name: /Manual Payment Verification & Access Activation/i })).toBeVisible();
    await adminPage.getByLabel(/Customer Email Address/i).fill("new.whatsapp@example.com");
    await adminPage.getByLabel(/Customer Name/i).fill("New WhatsApp Buyer");
    await adminPage.getByLabel(/Verified Bank Transaction Reference/i).fill("NIP-WA-E2E-7788");
    await adminPage.getByRole("button", { name: /Confirm Payment & Activate Access/i }).click();

    await expect(adminPage.getByText(/Payment Confirmed · New Account Provisioned & Access Activated/i)).toBeVisible();
    await expect(adminPage.getByText(/Confirmation & secure account setup instructions queued via Resend/i)).toBeVisible();
    await expect(adminPage.getByText("BLT-WA-20261210-E2E202").first()).toBeVisible();

    // Existing pending payment remains reconcilable in queue
    await expect(adminPage.getByText("BLT-DIG-20261201-E2E101").first()).toBeVisible();

    await adminContext.close();
    await readerContext.close();
  });
});
