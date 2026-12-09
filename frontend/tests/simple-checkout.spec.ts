import { test, expect } from "@playwright/test";
import { defaultConfig } from "../src/context/AppContext";

for (const width of [320, 390, 1280]) {
  test(`Receipt-first checkout and automatic approval update at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const user = { id: 42, name: "Test Reader", email: "reader@example.test", role: "reader", status: "active", ageGroup: "adult_mentor", onboardingCompletedAt: "2026-12-01", createdAt: "2026-12-01" };
    const account = { id: 1, bankName: "Test Bank", accountName: "Test Publisher", accountNumber: "0123456789", currency: "NGN", enabled: true, isDefault: true };
    let payment: Record<string, unknown> | null = null;
    let approved = false;
    let submitted: Record<string, unknown> | null = null;
    await page.route("**/api/v1/**", async (route) => {
      const path = new URL(route.request().url()).pathname.replace("/api/v1", "");
      let json: unknown = {};
      if (path === "/config") json = { ...defaultConfig, settings: { ...defaultConfig.settings, bankTransferEnabled: true }, payments: { configured: true, provider: "bank_transfer" } };
      else if (path === "/auth/me") json = { user };
      else if (path === "/me/digital-edition") json = {
        active: approved,
        purchases: payment ? [{
          id: 1,
          userId: 42,
          productCode: "digital_2027",
          productName: "2027 Digital Edition",
          amountKobo: 350000,
          currency: "NGN",
          paymentMethod: "bank_transfer",
          reference: "TEST-REF-7",
          transferReference: "",
          payerNote: "",
          status: approved ? "succeeded" : "pending",
          bankTransferId: 7,
          bankTransferStatus: approved ? "access_activated" : payment.status,
          adminNotes: "",
          verifiedAt: null,
          createdAt: "2026-12-08T16:33:47.562Z",
          updatedAt: "2026-12-08T16:33:47.562Z",
        }] : [],
        bankTransfer: { enabled: true },
        entitlement: approved ? { id: 1, status: "active", legacyPersistent: false, startsAt: "2027-01-01", expiresAt: "2028-01-01" } : null,
      };
      else if (path === "/bank-transfers/config") json = { enabled: true, digitalPriceKobo: 350000, accounts: [account], verificationNotice: "Our team confirms your transfer before access is granted." };
      else if (path === "/me/bank-transfers") json = { items: payment ? [{ ...payment, status: approved ? "access_activated" : payment.status }] : [] };
      else if (path === "/bank-transfers/initiate") {
        payment = { id: 7, paymentReference: "TEST-REF-7", orderKind: "digital_edition", expectedAmountKobo: 350000, status: "awaiting_transfer", bankAccount: account, createdAt: new Date().toISOString() };
        json = { payment };
      } else if (path === "/bank-transfers/7/submit") {
        submitted = route.request().postDataJSON();
        payment = { ...payment, status: "submitted", submittedAt: new Date().toISOString(), hasReceipt: true };
        json = { payment };
      }
      await route.fulfill({ json });
    });
    await page.goto("/digital-edition");
    await page.getByRole("button", { name: "Show bank details" }).click();
    await expect(page.getByText("0123456789", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Sender's Full Name")).toHaveValue("Test Reader");
    await expect(page.locator(".store-art")).toBeVisible();
    await expect(page.locator(".store-art .real-cover")).toBeVisible();
    const preSubmitLayout = await page.evaluate(() => {
      const vw = window.innerWidth;
      const docOverflow = document.documentElement.scrollWidth > vw + 1;
      const inputs = Array.from(
        document.querySelectorAll('.bt-form-grid input:not([type="file"]), .bt-form-grid .bt-file-input'),
      )
        .filter((el) => el.getBoundingClientRect().width > 0)
        .map((el) => {
          const r = el.getBoundingClientRect();
          const pr = el.parentElement ? el.parentElement.getBoundingClientRect() : null;
          return {
            w: Math.round(r.width),
            h: Math.round(r.height),
            overflowsParent: pr ? r.right > pr.right + 2 : false,
          };
        });
      const copyRights = Array.from(document.querySelectorAll(".bt-bank-card .bt-val-row .button")).map((b) =>
        Math.round(b.getBoundingClientRect().right),
      );
      const copyAligned =
        vw < 640
          ? copyRights.length <= 1 || Math.max(...copyRights) - Math.min(...copyRights) <= 2
          : true;
      const widths = new Set(inputs.map((i) => i.w));
      const archEl = document.querySelector(".store-art");
      const coverEl = document.querySelector(".store-art .real-cover");
      const coverAlignedInArch = (() => {
        if (!archEl || !coverEl) return false;
        const isVisible = (el: Element) => {
          const style = window.getComputedStyle(el);
          return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && parseFloat(style.opacity) > 0;
        };
        if (!isVisible(archEl) || !isVisible(coverEl)) return false;
        const arch = archEl.getBoundingClientRect();
        const cover = coverEl.getBoundingClientRect();
        if (arch.width <= 0 || arch.height <= 0 || cover.width <= 0 || cover.height <= 0) return false;
        const r = arch.width / 2;
        const cx = arch.left + r;
        const cy = arch.top + r;
        const centerDelta = Math.abs((cover.left - arch.left) - (arch.right - cover.right));
        const dLeft = Math.hypot(cover.left - cx, cover.top - cy);
        const dRight = Math.hypot(cover.right - cx, cover.top - cy);
        return centerDelta <= 1.5 && Math.abs(dLeft - r) <= 2 && Math.abs(dRight - r) <= 2 && dLeft <= r + 0.6 && dRight <= r + 0.6;
      })();
      return {
        docOverflow,
        anyParentOverflow: inputs.some((i) => i.overflowsParent),
        mobileUniformWidth: vw < 640 ? widths.size === 1 : true,
        copyAligned,
        coverAlignedInArch,
      };
    });
    expect(preSubmitLayout).toEqual({
      docOverflow: false,
      anyParentOverflow: false,
      mobileUniformWidth: true,
      copyAligned: true,
      coverAlignedInArch: true,
    });
    await page.getByRole("button", { name: "I’ve paid — send for confirmation" }).click();
    await expect(page.getByText("Upload your receipt, or enter your sending bank and transaction reference below.").first()).toBeVisible();
    await page.locator('input[type="file"]').setInputFiles({ name: "receipt.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64") });
    await page.getByRole("button", { name: "I’ve paid — send for confirmation" }).click();
    await expect(page.getByText("Payment awaiting confirmation", { exact: true })).toBeVisible();
    expect(submitted).toMatchObject({ senderName: "Test Reader", senderBank: "", transactionReference: "", amountKobo: 350000, receipt: { fileName: "receipt.png" } });
    expect(String(submitted!.transferDate)).toMatch(/Z$/);
    expect(await page.evaluate(() => {
      if (document.documentElement.scrollWidth > window.innerWidth) return false;
      for (const el of Array.from(document.querySelectorAll(".bookstore > *, .panel, .bt-panel, .bt-bank-card, .table-wrap"))) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.right > window.innerWidth + 2) return false;
      }
      return true;
    })).toBe(true);
    approved = true;
    await expect(page.getByText("2027 Digital Edition Active on Your Account")).toBeVisible({ timeout: 22000 });
    await expect(page.getByRole("link", { name: "Go to Reader Dashboard" })).toBeVisible();
  });
}
