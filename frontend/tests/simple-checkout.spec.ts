import { test, expect } from "@playwright/test";
import { defaultConfig } from "../src/context/AppContext";

test.use({ serviceWorkers: "block" });

const MOCK_ONLINE_ACCESS_PAYMENT = {
  enabled: true,
  durationMonths: 12,
  whatsappNumber: "+2349055002143",
  whatsappDisplay: "0905 500 2143",
  whatsappDigits: "2349055002143",
  countries: [
    {
      country: "NG" as const,
      countryName: "Nigeria",
      currency: "NGN" as const,
      priceMinor: 350000,
      formattedPrice: "₦3,500",
      bankAccount: {
        id: 1,
        bankName: "Access Bank",
        accountName: "Cossy Teens Consult Enterprises",
        accountNumber: "1996043204",
        routingNumber: "",
        sortCode: "",
        accountType: "",
        iban: "",
        swiftBic: "",
        instructions: "",
      },
    },
    {
      country: "US" as const,
      countryName: "United States",
      currency: "USD" as const,
      priceMinor: 300,
      formattedPrice: "$3",
      bankAccount: {
        id: 2,
        bankName: "Community Federal Savings Bank",
        accountName: "Cossy Teens Consult Enterprises",
        accountNumber: "8392019482",
        routingNumber: "026073150",
        sortCode: "",
        accountType: "Checking",
        iban: "",
        swiftBic: "",
        instructions: "",
      },
    },
  ],
};

for (const width of [320, 390, 768, 1280]) {
  test(`Simplified WhatsApp Online Access payment on Homepage and Digital Edition at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });

    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
      if (path === "/config") {
        await route.fulfill({
          json: {
            ...defaultConfig,
            settings: {
              ...defaultConfig.settings,
              bankTransferEnabled: true,
              digitalPriceUsdCents: 300,
            },
            onlineAccessPayment: MOCK_ONLINE_ACCESS_PAYMENT,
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

    // 1. Homepage prominently displays Online Access payment details without requiring login
    await page.goto("/");
    const homeCard = page.getByTestId("online-access-payment-card");
    await expect(homeCard).toBeVisible();
    await expect(homeCard.getByText("1996043204")).toBeVisible();
    await expect(homeCard.getByText("Cossy Teens Consult Enterprises")).toBeVisible();
    await expect(homeCard.getByText("₦3,500").first()).toBeVisible();

    // Incomplete/disabled United Kingdom option must NOT be displayed
    await expect(homeCard.getByRole("radio", { name: /United Kingdom/i })).toHaveCount(0);

    // Existing subscriber sign-in option is retained
    await expect(homeCard.getByRole("link", { name: /Sign in/i })).toBeVisible();

    // Switch to United States -> dynamically displays USD price, routing number & account number
    await homeCard.getByRole("radio", { name: /United States/i }).click();
    await expect(homeCard.getByText("$3").first()).toBeVisible();
    await expect(homeCard.getByText("026073150")).toBeVisible();
    await expect(homeCard.getByText("8392019482")).toBeVisible();

    // WhatsApp CTA stays disabled until a valid email address is entered
    const waBtn = homeCard.getByRole("button", { name: /Send Payment Receipt on WhatsApp/i });
    await expect(waBtn).toBeDisabled();
    await homeCard.getByLabel(/Your email address/i).fill("invalid-email");
    await homeCard.getByLabel(/Your email address/i).blur();
    await expect(homeCard.getByRole("alert")).toBeVisible();
    await expect(waBtn).toBeDisabled();

    // Enter valid email -> WhatsApp URL contains email, country, currency, and expected amount + receipt instruction
    await homeCard.getByLabel(/Your email address/i).fill("reader.us@example.com");
    await expect(waBtn).toBeEnabled();
    const waHref = await waBtn.getAttribute("data-whatsapp-url");
    expect(waHref).toContain("https://wa.me/2349055002143?text=");
    const decodedText = decodeURIComponent(waHref!.split("?text=")[1]);
    expect(decodedText).toContain("reader.us@example.com");
    expect(decodedText).toContain("United States");
    expect(decodedText).toContain("USD");
    expect(decodedText).toContain("$3");
    await expect(homeCard.getByText(/attach your payment receipt/i)).toBeVisible();

    // No horizontal overflow on Homepage
    const homeOverflow = await page.evaluate(
      () => document.documentElement.scrollWidth > window.innerWidth + 1,
    );
    expect(homeOverflow).toBe(false);

    // 2. Digital Edition page uses the same WhatsApp payment card (old checkout removed) & preserves 72% book cover arch
    await page.goto("/digital-edition");
    await expect(page.getByRole("button", { name: "Show bank details" })).toHaveCount(0);
    await expect(page.getByTestId("online-access-payment-card")).toBeVisible();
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
  });
}
