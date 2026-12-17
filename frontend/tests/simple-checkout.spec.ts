import { test, expect } from "@playwright/test";
import { defaultConfig } from "../src/context/AppContext";

test.use({ serviceWorkers: "block" });

const MOCK_ONLINE_ACCESS_PAYMENT = {
  enabled: true,
  defaultCountry: "NG" as const,
  durationMonths: 12,
  whatsappNumber: "+2349055002143",
  whatsappDisplay: "0905 500 2143",
  whatsappDigits: "2349055002143",
  countries: [
    {
      country: "NG" as const,
      countryName: "Nigeria",
      currency: "NGN" as const,
      available: true,
      unavailableReason: "",
      priceMinor: 350000,
      formattedPrice: "₦3,500",
      quoteToken: "blq1.mock-ng-quote-token.0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      bankAccount: {
        id: 1,
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult Enterprises",
        accountNumber: "1996043204",
        accountRail: "ng_local" as const,
        accountRailLabel: "Nigerian Local Bank Account",
        routingNumber: "",
        sortCode: "",
        accountType: "Nigerian Local Bank Account",
        iban: "",
        swiftBic: "",
        instructions: "",
      },
    },
    {
      country: "US" as const,
      countryName: "United States",
      currency: "USD" as const,
      available: true,
      unavailableReason: "",
      priceMinor: 500,
      formattedPrice: "$5.00",
      bankAccount: {
        id: 2,
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult",
        accountNumber: "2002256283",
        accountRail: "domiciliary" as const,
        accountRailLabel: "Foreign-Currency Domiciliary Account",
        routingNumber: "",
        sortCode: "",
        accountType: "USD Domiciliary Account",
        iban: "",
        swiftBic: "",
        instructions:
          "Transfer $5.00 (USD) to this Access Bank USD Domiciliary Account, then send your payment receipt on WhatsApp for verification.",
      },
    },
    {
      country: "GB" as const,
      countryName: "United Kingdom",
      currency: "GBP" as const,
      available: true,
      unavailableReason: "",
      priceMinor: 400,
      formattedPrice: "£4.00",
      bankAccount: {
        id: 3,
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult",
        accountNumber: "2002391667",
        accountRail: "domiciliary" as const,
        accountRailLabel: "Foreign-Currency Domiciliary Account",
        routingNumber: "",
        sortCode: "",
        accountType: "GBP Domiciliary Account",
        iban: "",
        swiftBic: "",
        instructions:
          "Transfer £4.00 (GBP) to this Access Bank GBP Domiciliary Account, then send your payment receipt on WhatsApp for verification.",
      },
    },
  ],
};

for (const width of [320, 390, 768, 1280]) {
  test(`All 3 countries (NG default, US $5.00, UK £4.00) on Homepage, Digital Edition and My Online Access at ${width}px`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    let signedIn = false;

    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
      if (path === "/config") {
        await route.fulfill({
          json: {
            ...defaultConfig,
            settings: {
              ...defaultConfig.settings,
              bankTransferEnabled: true,
              digitalPriceUsdCents: 500,
              digitalPriceGbpPence: 400,
            },
            onlineAccessPayment: MOCK_ONLINE_ACCESS_PAYMENT,
            payments: { configured: true, mode: "live", provider: "bank_transfer", publicKey: null },
          },
        });
        return;
      }
      if (path === "/auth/me") {
        await route.fulfill({
          json: {
            user: signedIn
              ? {
                  id: 42,
                  name: "Reader Demo",
                  email: "reader.demo@example.com",
                  role: "reader",
                  status: "active",
                  onboardingCompletedAt: "2026-12-01T00:00:00.000Z",
                  createdAt: "2026-12-01T00:00:00.000Z",
                }
              : null,
          },
        });
        return;
      }
      if (path === "/me/digital-edition") {
        await route.fulfill({ json: { active: false, entitlement: null, purchases: [] } });
        return;
      }
      if (path === "/online-access/payment-requests" && route.request().method() === "POST") {
        const body = route.request().postDataJSON() as {
          email: string;
          country: "NG" | "US" | "GB";
          idempotencyKey?: string;
          quoteToken?: string;
          displayedBankAccountId?: number;
          displayedAmountMinor?: number;
        };
        const chosen =
          MOCK_ONLINE_ACCESS_PAYMENT.countries.find((c) => c.country === body.country) ||
          MOCK_ONLINE_ACCESS_PAYMENT.countries[0];
        expect(body.displayedBankAccountId).toBe(chosen.bankAccount.id);
        expect(body.displayedAmountMinor).toBe(chosen.priceMinor);
        expect((body.idempotencyKey || "").length).toBeGreaterThanOrEqual(16);
        if (body.country === "NG") {
          expect(body.quoteToken).toBe(MOCK_ONLINE_ACCESS_PAYMENT.countries[0].quoteToken);
        }
        const ref = `BLT-DIG-20261217-${body.country}99`;
        const msg = [
          "Hello, I have made payment for The Balanced Life Devotional Online Access.",
          "",
          `Customer Email: ${body.email}`,
          `Payment Reference: ${ref}`,
          `Payment Country: ${chosen.countryName}`,
          `Currency: ${chosen.currency}`,
          `Expected Amount: ${chosen.formattedPrice}`,
          "",
          "I have attached my payment receipt screenshot/PDF for verification.",
        ].join("\n");
        await route.fulfill({
          json: {
            reused: false,
            paymentId: 501,
            paymentReference: ref,
            status: "awaiting_verification",
            statusLabel: "Awaiting Verification",
            rawStatus: "submitted",
            statusToken: "mock-status-token-1234567890",
            email: body.email,
            country: chosen.country,
            countryName: chosen.countryName,
            currency: chosen.currency,
            expectedAmountMinor: chosen.priceMinor,
            formattedAmount: chosen.formattedPrice,
            whatsappUrl: `https://wa.me/2349055002143?text=${encodeURIComponent(msg)}`,
            whatsappMessage: msg,
            whatsappDisplay: "0905 500 2143",
            bankAccount: chosen.bankAccount,
            createdAt: "2026-12-17T08:00:00.000Z",
          },
        });
        return;
      }
      if (path === "/online-access/payment-requests/status" && route.request().method() === "POST") {
        const body = route.request().postDataJSON() as {
          paymentReference: string;
          statusToken?: string;
          email?: string;
        };
        expect(body.statusToken).toBe("mock-status-token-1234567890");
        expect(body.email).toBeUndefined();
        await route.fulfill({
          json: {
            paymentReference: body.paymentReference,
            status: "verified",
            statusLabel: "Payment Verified",
            rawStatus: "access_activated",
            email: "reader.intl@example.com",
            country: "NG",
            countryName: "Nigeria",
            currency: "NGN",
            expectedAmountMinor: 350000,
            formattedAmount: "₦3,500",
            receiptNumber: "BLR-20261217-000501",
            verifiedAt: "2026-12-17T08:05:00.000Z",
            createdAt: "2026-12-17T08:00:00.000Z",
          },
        });
        return;
      }
      if (path === "/me/subscription") {
        await route.fulfill({ json: { subscription: null, payments: [], printedOrders: [] } });
        return;
      }
      await route.fulfill({ json: {} });
    });

    // 1. Homepage: simplified layout (shortened hero, payment card immediately after hero, compact printed book card, no removed sections)
    await page.goto("/");
    await expect(page.locator(".hero.hero-compact .real-cover")).toBeVisible();
    await expect(page.getByRole("link", { name: /Get Online Access/i })).toBeVisible();
    await expect(page.getByRole("link", { name: /Read Free Sample/i })).toBeVisible();
    await expect(page.locator(".home-printed-card")).toBeVisible();
    await expect(page.locator(".home-printed-card").getByRole("link", { name: /Order Printed Book/i })).toBeVisible();
    await expect(page.locator(".journey-strip")).toHaveCount(0);
    await expect(page.locator(".five-step-grid")).toHaveCount(0);
    await expect(page.locator(".pricing-section")).toHaveCount(0);
    await expect(page.locator(".author-band")).toHaveCount(0);
    await expect(page.locator(".install-invite")).toHaveCount(0);
    await expect(page.locator(".upcoming-banner")).toHaveCount(0);

    const homeCard = page.getByTestId("online-access-payment-card");
    await expect(homeCard).toBeVisible();

    const ngRadio = homeCard.getByRole("radio", { name: /Nigeria/i });
    const usRadio = homeCard.getByRole("radio", { name: /United States/i });
    const gbRadio = homeCard.getByRole("radio", { name: /United Kingdom/i });
    await expect(ngRadio).toHaveAttribute("aria-checked", "true");
    await expect(usRadio).toBeVisible();
    await expect(gbRadio).toBeVisible();

    await expect(homeCard.getByText("1996043204")).toBeVisible();
    await expect(homeCard.getByText("Cossy Teens Consult Enterprises")).toBeVisible();
    await expect(homeCard.getByText("₦3,500").first()).toBeVisible();
    await expect(homeCard.getByRole("link", { name: /Sign in/i })).toBeVisible();

    // Email validation required before submitting payment request
    const madePayBtn = homeCard.getByRole("button", { name: /I've Made Payment/i });
    await expect(madePayBtn).toBeDisabled();
    await homeCard.getByLabel(/Your email address/i).fill("reader.intl@example.com");
    await expect(madePayBtn).toBeEnabled();

    // Switch to United States -> $5.00, Access Bank 2002256283, Cossy Teens Consult, USD Domiciliary Account
    await usRadio.click();
    await expect(usRadio).toHaveAttribute("aria-checked", "true");
    await expect(homeCard.getByText("$5.00").first()).toBeVisible();
    await expect(homeCard.getByText("2002256283")).toBeVisible();
    await expect(homeCard.getByText("Cossy Teens Consult", { exact: true })).toBeVisible();
    await expect(homeCard.getByText("USD Domiciliary Account").first()).toBeVisible();

    // Switch to United Kingdom -> £4.00, Access Bank 2002391667, Cossy Teens Consult, GBP Domiciliary Account
    await gbRadio.click();
    await expect(gbRadio).toHaveAttribute("aria-checked", "true");
    await expect(homeCard.getByText("£4.00").first()).toBeVisible();
    await expect(homeCard.getByText("2002391667")).toBeVisible();
    await expect(homeCard.getByText("GBP Domiciliary Account").first()).toBeVisible();

    // Submit payment request (saves persistent reference BEFORE opening WhatsApp)
    await ngRadio.click();
    await madePayBtn.click();
    await expect(homeCard.getByTestId("oa-payment-reference")).toHaveText("BLT-DIG-20261217-NG99");
    await expect(homeCard.getByText(/Awaiting Verification/i).first()).toBeVisible();

    const waBtn = homeCard.getByRole("link", { name: /Open WhatsApp to Send Receipt/i });
    await expect(waBtn).toBeVisible();
    const decodedText = decodeURIComponent((await waBtn.getAttribute("href"))!.split("?text=")[1]);
    expect(decodedText).toContain("reader.intl@example.com");
    expect(decodedText).toContain("BLT-DIG-20261217-NG99");
    expect(decodedText).toContain("Nigeria");
    expect(decodedText).toContain("NGN");
    expect(decodedText).toContain("₦3,500");

    await expect(homeCard.getByText(/Attach your payment receipt manually/i).first()).toBeVisible();

    // Refresh status -> transitions to Payment Verified
    await homeCard.getByRole("button", { name: /Refresh status/i }).click();
    await expect(homeCard.getByText(/Payment Verified/i).first()).toBeVisible();
    await homeCard.getByRole("button", { name: /Start another payment/i }).click();

    const homeOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(homeOverflow).toBe(false);

    // 2. Digital Edition page: Nigeria default, all 3 countries work, old checkout removed, 72% book cover arch intact
    await page.goto("/digital-edition");
    await expect(page.getByRole("button", { name: "Show bank details" })).toHaveCount(0);
    const digCard = page.getByTestId("online-access-payment-card");
    await expect(digCard).toBeVisible();
    await expect(digCard.getByRole("radio", { name: /Nigeria/i })).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(".store-art")).toBeVisible();
    await expect(page.locator(".store-art .real-cover")).toBeVisible();

    const layoutCheck = await page.evaluate(() => {
      const vw = window.innerWidth;
      const docOverflow = document.documentElement.scrollWidth > vw + 1;
      const copyRights = Array.from(document.querySelectorAll(".oa-copy-btn")).map((b) =>
        Math.round(b.getBoundingClientRect().right),
      );
      const copyAligned =
        copyRights.length <= 1 || Math.max(...copyRights) - Math.min(...copyRights) <= 2;

      const archEl = document.querySelector(".store-art");
      const coverEl = document.querySelector(".store-art .real-cover");
      const coverAlignedInArch = (() => {
        if (!archEl || !coverEl) return false;
        const isVisible = (el: Element) => {
          const style = window.getComputedStyle(el);
          return (
            style.display !== "none" &&
            style.visibility !== "hidden" &&
            style.visibility !== "collapse" &&
            parseFloat(style.opacity) > 0
          );
        };
        if (!isVisible(archEl) || !isVisible(coverEl)) return false;
        const arch = archEl.getBoundingClientRect();
        const cover = coverEl.getBoundingClientRect();
        if (arch.width <= 0 || arch.height <= 0 || cover.width <= 0 || cover.height <= 0) return false;
        const r = arch.width / 2;
        const cx = arch.left + r;
        const cy = arch.top + r;
        const centerDelta = Math.abs(cover.left - arch.left - (arch.right - cover.right));
        const dLeft = Math.hypot(cover.left - cx, cover.top - cy);
        const dRight = Math.hypot(cover.right - cx, cover.top - cy);
        return (
          centerDelta <= 1.5 &&
          Math.abs(dLeft - r) <= 2 &&
          Math.abs(dRight - r) <= 2 &&
          dLeft <= r + 0.6 &&
          dRight <= r + 0.6
        );
      })();

      return { docOverflow, copyAligned, coverAlignedInArch };
    });

    expect(layoutCheck).toEqual({
      docOverflow: false,
      copyAligned: true,
      coverAlignedInArch: true,
    });

    // 3. My Online Access (/subscription) for signed-in reader shows all 3 countries with Nigeria default
    signedIn = true;
    await page.goto("/subscription");
    const subCard = page.getByTestId("online-access-payment-card");
    await expect(subCard).toBeVisible();
    await expect(subCard.getByRole("radio", { name: /Nigeria/i })).toHaveAttribute("aria-checked", "true");
    await subCard.getByRole("radio", { name: /United Kingdom/i }).click();
    await expect(subCard.getByText("2002391667")).toBeVisible();
    await expect(subCard.getByText("£4.00").first()).toBeVisible();
  });
}

test("Unavailable country is clearly identified in selector rather than silently hidden", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if (path === "/config") {
      await route.fulfill({
        json: {
          ...defaultConfig,
          settings: { ...defaultConfig.settings, bankTransferEnabled: true },
          onlineAccessPayment: {
            ...MOCK_ONLINE_ACCESS_PAYMENT,
            countries: [
              MOCK_ONLINE_ACCESS_PAYMENT.countries[0],
              MOCK_ONLINE_ACCESS_PAYMENT.countries[1],
              {
                country: "GB",
                countryName: "United Kingdom",
                currency: "GBP",
                available: false,
                unavailableReason: "United Kingdom (GBP) bank transfer account is temporarily unavailable.",
                priceMinor: 400,
                formattedPrice: "£4.00",
                bankAccount: null,
              },
            ],
          },
          payments: { configured: true, mode: "live", provider: "bank_transfer", publicKey: null },
        },
      });
      return;
    }
    if (path === "/auth/me") {
      await route.fulfill({ json: { user: null } });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  const card = page.getByTestId("online-access-payment-card");
  await expect(card.getByRole("radio", { name: /Nigeria/i })).toHaveAttribute("aria-checked", "true");
  const ukRadio = card.getByRole("radio", { name: /United Kingdom/i });
  await expect(ukRadio).toBeVisible();
  await expect(ukRadio).toContainText(/Temporarily unavailable/i);
  await ukRadio.click();
  await expect(card.getByTestId("oa-country-unavailable")).toBeVisible();
  await expect(card.getByText("2002391667")).toHaveCount(0);
  await card.getByRole("button", { name: /Pay in Nigeria/i }).click();
  await expect(card.getByRole("radio", { name: /Nigeria/i })).toHaveAttribute("aria-checked", "true");
  await expect(card.getByText("1996043204")).toBeVisible();
});

test("Mid-flight price/account change reconciliation (409) & verified 6-digit email status recovery", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let priceUpdated = false;
  let capturedReconcilePayload: Record<string, unknown> | null = null;

  await page.route("**/api/v1/**", async (route) => {
    const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
    if (path === "/config") {
      const ngPrice = priceUpdated ? 450000 : 350000;
      const ngFormatted = priceUpdated ? "₦4,500" : "₦3,500";
      await route.fulfill({
        json: {
          ...defaultConfig,
          settings: { ...defaultConfig.settings, bankTransferEnabled: true },
          onlineAccessPayment: {
            ...MOCK_ONLINE_ACCESS_PAYMENT,
            countries: [
              {
                ...MOCK_ONLINE_ACCESS_PAYMENT.countries[0],
                priceMinor: ngPrice,
                formattedPrice: ngFormatted,
              },
              MOCK_ONLINE_ACCESS_PAYMENT.countries[1],
              MOCK_ONLINE_ACCESS_PAYMENT.countries[2],
            ],
          },
          payments: { configured: true, mode: "live", provider: "bank_transfer", publicKey: null },
        },
      });
      return;
    }
    if (path === "/auth/me") {
      await route.fulfill({ json: { user: null } });
      return;
    }
    if (path === "/online-access/payment-requests" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      if (!body.confirmAlreadyTransferred) {
        priceUpdated = true;
        await route.fulfill({
          status: 409,
          json: {
            message:
              "Payment details were updated after you opened this page. Confirm below if you already transferred using the earlier details.",
            code: "PAYMENT_DETAILS_CHANGED",
            quoteVerified: true,
            previousAccountValid: true,
          },
        });
        return;
      }
      capturedReconcilePayload = body;
      await route.fulfill({
        json: {
          reused: false,
          paymentId: 777,
          paymentReference: "BLT-DIG-20261217-REC77",
          status: "awaiting_verification",
          statusLabel: "Awaiting Verification",
          rawStatus: "submitted",
          statusToken: "reconciled-token-1234567890",
          email: body.email,
          country: "NG",
          countryName: "Nigeria",
          currency: "NGN",
          expectedAmountMinor: 350000,
          formattedAmount: "₦3,500",
          whatsappMessage: "Ref BLT-DIG-20261217-REC77 ₦3,500",
          whatsappUrl: "https://wa.me/2349055002143?text=reconciled",
          whatsappDisplay: "0905 500 2143",
          bankAccount: MOCK_ONLINE_ACCESS_PAYMENT.countries[0].bankAccount,
          createdAt: "2026-12-17T08:10:00.000Z",
        },
      });
      return;
    }
    if (path === "/online-access/payment-requests/recovery/request" && route.request().method() === "POST") {
      await route.fulfill({
        json: {
          ok: true,
          expiresInSeconds: 600,
          message:
            "If a matching payment request exists for that email address, we have sent a 6-digit verification code.",
        },
      });
      return;
    }
    if (path === "/online-access/payment-requests/recovery/verify" && route.request().method() === "POST") {
      const body = route.request().postDataJSON() as { email: string; code: string };
      expect(body.code).toBe("654321");
      await route.fulfill({
        json: {
          reused: false,
          paymentId: 777,
          paymentReference: "BLT-DIG-20261217-REC77",
          status: "verified",
          statusLabel: "Payment Verified",
          rawStatus: "access_activated",
          statusToken: "recovered-token-9876543210",
          email: body.email,
          country: "NG",
          countryName: "Nigeria",
          currency: "NGN",
          expectedAmountMinor: 350000,
          formattedAmount: "₦3,500",
          receiptNumber: "BLR-20261217-000777",
          whatsappMessage: "Ref BLT-DIG-20261217-REC77",
          whatsappUrl: "https://wa.me/2349055002143?text=verified",
          whatsappDisplay: "0905 500 2143",
          createdAt: "2026-12-17T08:10:00.000Z",
        },
      });
      return;
    }
    await route.fulfill({ json: {} });
  });

  await page.goto("/");
  const card = page.getByTestId("online-access-payment-card");
  await card.getByLabel(/Your email address/i).fill("reconcile.reader@example.com");
  await card.getByRole("button", { name: /I've Made Payment/i }).click();

  // Inline 409 notice appears & lets customer safely save their already-sent transfer
  const mismatchNotice = card.getByTestId("oa-payment-details-changed");
  await expect(mismatchNotice).toBeVisible();
  await mismatchNotice.getByRole("button", { name: /I already transferred ₦3,500/i }).click();
  await expect(card.getByTestId("oa-payment-reference")).toHaveText("BLT-DIG-20261217-REC77");
  expect(capturedReconcilePayload).not.toBeNull();
  expect(capturedReconcilePayload!.confirmAlreadyTransferred).toBe(true);
  expect(capturedReconcilePayload!.quoteToken).toBe(MOCK_ONLINE_ACCESS_PAYMENT.countries[0].quoteToken);
  expect(capturedReconcilePayload!.displayedAmountMinor).toBe(350000);
  expect(capturedReconcilePayload!.displayedBankAccountId).toBe(1);

  // Start fresh & test verified 6-digit email recovery flow under "Check payment status"
  await card.getByRole("button", { name: /Use a different email or country/i }).click();
  await card.getByRole("button", { name: /Check payment status/i }).click();
  await card.locator(".oa-lookup-form input[type='email']").fill("reconcile.reader@example.com");
  await card.getByRole("button", { name: /Email 6-Digit Verification Code/i }).click();
  await expect(card.getByText(/we have sent a 6-digit verification code/i)).toBeVisible();
  await card.locator(".oa-lookup-form input[inputmode='numeric']").fill("654321");
  await card.getByRole("button", { name: /Verify & Check Status/i }).click();
  await expect(card.getByTestId("oa-payment-reference")).toHaveText("BLT-DIG-20261217-REC77");
  await expect(card.getByText(/Payment Verified/i).first()).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
});
