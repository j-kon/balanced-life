import { test, expect } from "@playwright/test";
import { defaultConfig } from "../src/context/AppContext";

const ADMIN_URL = "http://127.0.0.1:5174";

test.describe("Direct Bank Transfer & Payment Verification E2E", () => {
  test("Customer checkout, transfer proof submission, admin verification, CSV reconciliation, bulk token lookup & official receipt", async ({
    browser,
  }) => {
    const ngnAccount = {
      id: 1,
      bankName: "Access Bank",
      accountName: "Cossy Teens Consult Enterprises",
      accountNumber: "1996043204",
      currency: "NGN" as const,
      isDefault: true,
      enabled: true,
      instructions:
        "Transfer the exact Naira amount and include your unique Balanced Life payment reference in the narration.",
      updatedAt: "2026-12-01T09:00:00.000Z",
    };

    type PaymentRecord = {
      id: number;
      paymentReference: string;
      orderKind: "digital_edition" | "printed_order" | "bulk_order";
      bankAccountId: number;
      bankAccount: typeof ngnAccount;
      customerName: string;
      customerEmail: string;
      expectedAmountKobo: number;
      submittedAmountKobo: number | null;
      verifiedAmountKobo: number | null;
      currency: string;
      status: string;
      senderName: string;
      senderBank: string;
      transactionReference: string;
      confirmedBankTxRef: string;
      transferDate: string | null;
      hasReceipt: boolean;
      receiptFileName: string;
      receiptNumber: string | null;
      adminNotes: string;
      clarificationMessage: string;
      rejectionReason: string;
      verifiedAt: string | null;
      activatedAt: string | null;
      createdAt: string;
      submittedAt?: string;
    };

    const payments: PaymentRecord[] = [];
    const statementLines: Array<Record<string, unknown>> = [];
    let nextPaymentId = 101;

    const readerContext = await browser.newContext();
    const page = await readerContext.newPage();

    // Intercept bank-transfer & auth/config endpoints cleanly for deterministic browser E2E
    await page.route("**/api/v1/config", async (route) => {
      const json = structuredClone(defaultConfig);
      json.settings = {
        ...json.settings,
        bankTransferEnabled: true,
        digitalEditionPriceKobo: 350000,
        hardcoverPriceKobo: 500000,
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
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          user: {
            id: 42,
            name: "Adaeze E2E Reader",
            email: "adaeze.e2e@example.com",
            role: "reader",
            status: "active",
            createdAt: "2026-12-01T08:00:00.000Z",
          },
        }),
      });
    });

    await page.route("**/api/v1/me/digital-edition", async (route) => {
      const active = payments.some((p) => p.orderKind === "digital_edition" && p.status === "access_activated");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          active,
          access: { hasFullAccess: active, status: active ? "active" : "none" },
          entitlement: active
            ? {
                id: 1,
                status: "active",
                editionYear: 2027,
                startsAt: "2026-12-01T09:00:00.000Z",
                expiresAt: "2027-12-01T09:00:00.000Z",
                daysRemaining: 365,
              }
            : null,
          purchases: [],
          settings: { digitalEditionPriceKobo: 350000, digitalAccessDurationMonths: 12 },
        }),
      });
    });

    await page.route("**/api/v1/me/subscription", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ subscription: null, payments: [], printedOrders: [] }),
      });
    });

    await page.route("**/api/v1/me/bulk-orders", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: [] }),
      });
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
          verificationNotice:
            "Bank transfer verification is not instant. Access is activated once our finance team confirms cleared funds.",
        }),
      });
    });

    await page.route("**/api/v1/me/bank-transfers", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ items: payments }),
      });
    });

    await page.route("**/api/v1/bank-transfers/order-status**", async (route) => {
      const url = new URL(route.request().url());
      const orderKind = url.searchParams.get("orderKind");
      const orderId = Number(url.searchParams.get("orderId"));
      const token = url.searchParams.get("token");
      if (orderKind === "bulk_order" && orderId === 77 && token === "BLK_VALID_E2E_TOKEN") {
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
            items: payments.filter((p) => p.orderKind === "bulk_order"),
          }),
        });
        return;
      }
      await route.fulfill({
        status: 403,
        contentType: "application/json",
        body: JSON.stringify({ error: "Invalid or missing bulk order access token." }),
      });
    });

    await page.route("**/api/v1/bank-transfers/initiate", async (route) => {
      const body = route.request().postDataJSON() as { orderKind: "digital_edition" | "printed_order" | "bulk_order" };
      const id = nextPaymentId++;
      const ref = `BLT-${body.orderKind === "bulk_order" ? "BLK" : "DIG"}-20261201-E2E${id}`;
      const rec: PaymentRecord = {
        id,
        paymentReference: ref,
        orderKind: body.orderKind,
        bankAccountId: 1,
        bankAccount: ngnAccount,
        customerName: "Adaeze E2E Reader",
        customerEmail: "adaeze.e2e@example.com",
        expectedAmountKobo: body.orderKind === "bulk_order" ? 10000000 : 350000,
        submittedAmountKobo: null,
        verifiedAmountKobo: null,
        currency: "NGN",
        status: "awaiting_transfer",
        senderName: "",
        senderBank: "",
        transactionReference: "",
        confirmedBankTxRef: "",
        transferDate: null,
        hasReceipt: false,
        receiptFileName: "",
        receiptNumber: null,
        adminNotes: "",
        clarificationMessage: "",
        rejectionReason: "",
        verifiedAt: null,
        activatedAt: null,
        createdAt: "2026-12-01T09:00:00.000Z",
      };
      payments.unshift(rec);
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ payment: rec, bankAccount: ngnAccount }),
      });
    });

    await page.route("**/api/v1/bank-transfers/*/submit", async (route) => {
      const body = route.request().postDataJSON() as {
        senderName: string;
        senderBank: string;
        amountKobo: number;
        transactionReference: string;
        transferDate: string;
      };
      const id = Number(route.request().url().split("/bank-transfers/")[1].split("/")[0]);
      const target = payments.find((p) => p.id === id)!;
      target.senderName = body.senderName;
      target.senderBank = body.senderBank;
      target.submittedAmountKobo = body.amountKobo;
      target.transactionReference = body.transactionReference;
      target.transferDate = body.transferDate;
      target.hasReceipt = true;
      target.status = "submitted";
      target.submittedAt = new Date().toISOString();
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          payment: target,
          message: "Transfer proof submitted for finance verification.",
        }),
      });
    });

    await page.route("**/api/v1/bank-transfers/*/receipt**", async (route) => {
      const id = Number(route.request().url().split("/bank-transfers/")[1].split("/")[0]);
      const target = payments.find((p) => p.id === id)!;
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          receipt: {
            receiptNumber: target.receiptNumber || `BLR-20261201-000${target.id}`,
            paymentReference: target.paymentReference,
            orderKind: target.orderKind,
            customerName: target.customerName,
            customerEmail: target.customerEmail,
            amountKobo: target.verifiedAmountKobo || target.expectedAmountKobo,
            currency: "NGN",
            bankName: ngnAccount.bankName,
            accountName: ngnAccount.accountName,
            senderName: target.senderName,
            senderBank: target.senderBank,
            transactionReference: target.confirmedBankTxRef || target.transactionReference,
            verifiedAt: target.verifiedAt || "2026-12-01T09:15:00.000Z",
            activatedAt: target.activatedAt || "2026-12-01T09:15:00.000Z",
            publisher: "Cossy Teens Consult Enterprises · Abuja, Nigeria",
          },
        }),
      });
    });

    // 1. Customer Digital Edition Checkout on /digital-edition
    await page.goto("/digital-edition");
    await expect(page.getByRole("heading", { name: /Get online access|Pay by bank transfer/i })).toBeVisible();
    await page.getByRole("button", { name: /Show bank details/i }).click();

    await expect(page.getByText("1996043204").first()).toBeVisible();
    await expect(page.getByText("Cossy Teens Consult Enterprises", { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/BLT-DIG-20261201-E2E101/).first()).toBeVisible();

    // Fill "I have made the transfer" form
    await page.getByLabel(/Sender.*Name/i).fill("Adaeze E2E Reader");
    await page.getByText("No receipt? Add bank details, or leave a note").click();
    await page.getByLabel(/Sending bank/i).fill("GTBank");
    await page.getByLabel(/Amount Transferred/i).fill("3500");
    await page.getByLabel(/Bank reference/i).fill("NIP-E2E-20261201-001");
    await page.locator('input[type="file"]').setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64") });
    await page.getByRole("button", { name: /I’ve paid — send for confirmation/i }).click();

    await expect(page.getByText(/submitted/i).first()).toBeVisible();

    // 2. Guest Bulk Order Approved Quotation lookup with secure token on /bulk-quotation
    await page.goto("/bulk-quotation?bulkOrderId=77&token=BLK_VALID_E2E_TOKEN");
    await expect(page.getByText(/Grace Youth Fellowship/i).first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /Get online access|Pay by bank transfer/i }).first()).toBeVisible();

    // 3. Admin Verification & CSV Reconciliation on Admin Portal (http://127.0.0.1:5174/payments)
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
            pendingDigitalPurchases: 0,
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
          },
          paymentsConfig: {
            configured: true,
            provider: "bank_transfer",
            mode: "live",
            publicKey: null,
          },
          paymentProvider: { configured: false, mode: "unconfigured" },
          emailProvider: { configured: false },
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

    await adminPage.route("**/api/v1/admin/bank-accounts", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ accounts: [ngnAccount], auditLogs: [] }),
      });
    });

    await adminPage.route("**/api/v1/admin/bank-transfers**", async (route) => {
      const url = route.request().url();
      if (url.endsWith("/receipt-file")) { await route.fulfill({ json: { fileName: "receipt.png", mimeType: "image/png", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==", sha256: "test-receipt" } }); return; }
      if (url.endsWith("/audit")) { await route.fulfill({ json: { events: [] } }); return; }
      if (url.includes("/verify") && route.request().method() === "POST") {
        const body = route.request().postDataJSON() as {
          fundsReceivedConfirmed: boolean;
          confirmedBankTxRef: string;
          verifiedAmountKobo: number;
          receivingBankAccountId: number;
        };
        expect(body.fundsReceivedConfirmed).toBe(true);
        expect(body.confirmedBankTxRef).toBe("BANK-NIP-E2E-001");
        expect(body.verifiedAmountKobo).toBe(350000);
        expect(body.receivingBankAccountId).toBe(1);

        const target = payments[0];
        target.status = "access_activated";
        target.verifiedAmountKobo = body.verifiedAmountKobo;
        target.confirmedBankTxRef = body.confirmedBankTxRef;
        target.receiptNumber = `BLR-20261201-000${target.id}`;
        target.verifiedAt = "2026-12-01T09:15:00.000Z";
        target.activatedAt = "2026-12-01T09:15:00.000Z";
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ replayed: false, payment: target }),
        });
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

    await adminPage.route("**/api/v1/admin/bank-statements**", async (route) => {
      const url = route.request().url();
      if (url.includes("/import") && route.request().method() === "POST") {
        const body = route.request().postDataJSON() as { dryRun: boolean };
        const line = {
          id: 501,
          txDate: "2026-12-01",
          amountKobo: 350000,
          currency: "NGN",
          referenceToken: "NIP-STMT-E2E-501",
          narrationSummary: "Transfer BLT-DIG-20261201-E2E101",
          classification: "strong_match",
          suggestedPaymentId: 101,
          suggestedPaymentReference: "BLT-DIG-20261201-E2E101",
        };
        if (!body.dryRun && statementLines.length === 0) {
          statementLines.push({
            id: 501,
            tx_date: "2026-12-01",
            amount_kobo: 350000,
            currency: "NGN",
            reference_token: "NIP-STMT-E2E-501",
            narration_summary: "Transfer BLT-DIG-20261201-E2E101",
            match_classification: "strong_match",
            suggested_payment_id: 101,
            suggested_payment_reference: "BLT-DIG-20261201-E2E101",
          });
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ dryRun: body.dryRun, lines: [line] }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ imports: [], lines: statementLines }),
      });
    });

    await adminPage.goto(`${ADMIN_URL}/payments`);
    await expect(adminPage.getByText("BLT-DIG-20261201-E2E101").first()).toBeVisible();
    await adminPage.getByRole("button", { name: /^Verify$/i }).first().click();

    // Strict verification dialog requires confirmed bank tx ID, verified amount, and funds-received confirmation
    const dialog = adminPage.getByRole("region", { name: /Confirm funds received/i });
    await expect(dialog).toBeVisible();
    await expect(adminPage.getByRole("img", { name: "Uploaded bank transfer receipt" })).toBeVisible();
    await dialog.getByLabel(/Confirmed Bank Transaction ID/i).fill("BANK-NIP-E2E-001");
    await dialog.getByLabel(/Verified Credit Amount Received/i).fill("3500");
    await dialog.getByLabel(/I confirm that cleared funds/i).check();
    await dialog.getByRole("button", { name: /Confirm Funds & Activate Access/i }).click();

    await expect(adminPage.getByText(/access activated/i).first()).toBeVisible();

    // CSV Statement Reconciliation Dry-Run Preview
    await adminPage.getByRole("button", { name: /CSV Reconciliation/i }).click();
    await adminPage
      .getByPlaceholder(/Date,Credit,Reference/i)
      .fill("Date,Credit,Reference,Narration,Sender\n2026-12-01,3500,NIP-STMT-E2E-501,Transfer BLT-DIG-20261201-E2E101,Adaeze");
    await adminPage.getByRole("button", { name: /Preview Matches/i }).click();
    await expect(adminPage.getByText(/strong match/i).first()).toBeVisible();

    // 4. Customer downloads Official Payment Receipt on /subscription
    await page.goto("/subscription");
    await expect(page.getByText(/BLT-DIG-20261201-E2E101/).first()).toBeVisible();
    await page.getByRole("button", { name: /Receipt/i }).first().click();
    await expect(page.getByText(/BLR-20261201-000101/).first()).toBeVisible();
    await expect(page.getByText(/BANK-NIP-E2E-001/).first()).toBeVisible();

    await adminContext.close();
    await readerContext.close();
  });
});
