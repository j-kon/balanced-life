import { test, expect } from "@playwright/test";
import { defaultConfig } from "../src/context/AppContext";

const message = "Hello, I would like to make an inquiry about The Balanced Life Devotional.";
for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`WhatsApp support at ${width}px in ${theme} theme`, async ({ page, context }) => {
      await page.setViewportSize({ width, height: 900 });
      await page.addInitScript((value) => localStorage.setItem("bld_theme", value), theme);
      await page.route("**/api/v1/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        await route.fulfill({ json: path.endsWith("/config") ? defaultConfig : { user: null } });
      });
      for (const path of ["/contact", "/digital-edition", "/bookstore", "/bulk-orders"]) {
        await page.goto(path);
        const links = page.getByRole("link", { name: "Chat on WhatsApp", exact: true });
        await expect(links.first()).toBeVisible();
        for (const link of await links.all()) {
          const url = new URL((await link.getAttribute("href"))!);
          expect(url.origin + url.pathname).toBe("https://wa.me/2349055002143");
          expect(url.searchParams.get("text")).toBe(message);
          expect(await link.getAttribute("target")).toBe("_blank");
          expect(await link.getAttribute("rel")).toContain("noopener");
          await expect(link.locator("svg")).toBeAttached();
          expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        const noClippedChildren = await page.evaluate(() => {
          const w = window.innerWidth;
          if (document.documentElement.scrollWidth > w) return false;
          const main = document.querySelector("main") || document.body;
          for (const el of Array.from(main.querySelectorAll(".panel, .bt-panel, .bookstore > *"))) {
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.right > w + 2) return false;
          }
          return true;
        });
        expect(noClippedChildren).toBeTruthy();
        if (path === "/contact") {
          await expect(page.getByText(defaultConfig.settings.contactEmail, { exact: true }).first()).toBeVisible();
          await expect(page.getByText("0905 500 2143", { exact: false }).first()).toBeVisible();
        }
        if (width === 1280) {
          await expect(page.locator("footer").getByRole("link", { name: "Chat on WhatsApp" })).toBeVisible();
        }
      }
      let openedUrl = "";
      await context.route("https://wa.me/**", async (route) => {
        openedUrl = route.request().url();
        await route.fulfill({ body: "WhatsApp handoff" });
      });
      const [popup] = await Promise.all([
        page.waitForEvent("popup"),
        page.getByRole("link", { name: "Chat on WhatsApp", exact: true }).first().click(),
      ]);
      await expect.poll(() => openedUrl).toContain("https://wa.me/2349055002143?text=");
      await popup.close();
    });
  }
}
