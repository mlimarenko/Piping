import { captureLayoutThemes, expect, expectRoutedPage, openActionsMenu, test } from "./fixtures";
import {
  inventoryCategories,
  isPseudoInventoryRailKey,
} from "../../src/features/inventory/components/inventory/inventoryCategories";

const viewports = [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
] as const;

for (const width of [320, 1440]) {
  test(`inventory links stay put while counts arrive at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      const ready = new Promise<void>(resolve => window.addEventListener("release-disks", () => resolve(), { once: true }));
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.pathname === "/api/v1/inventory/virtual-disks") {
          await ready;
          const limit = Number(url.searchParams.get("limit"));
          const items = Array.from({ length: limit }, (_, index) => ({ id: `disk-${index}`, name: `Disk ${index}`, size: 10 }));
          return Response.json({ items, total: 183, limit, offset: 0 });
        }
        return original(input, init);
      };
    });
    await page.goto("/inventory/resources?entity=Virtual+Disks&lang=ru");
    const links = page.locator('[data-slot="section-link"]');
    const disks = links.filter({ hasText: "Виртуальные диски" });
    await disks.focus();
    await page.evaluate(() => document.fonts.ready);
    const geometry = () => links.evaluateAll(nodes => nodes.map(node => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return [x, y, width, height];
    }));
    const before = await geometry();
    const proof = process.env.PIPING_UI_PROOF_DIR;
    await captureLayoutThemes(page, proof, `disks-pending-${width}`);
    await page.evaluate(() => window.dispatchEvent(new Event("release-disks")));
    await expect(disks).toHaveAccessibleName("Виртуальные диски 183");
    const first = await geometry();
    await expect(links.filter({ hasText: "Виртуализация" })).toHaveAccessibleName(/Виртуализация \d+$/);
    await captureLayoutThemes(page, proof, `disks-ready-${width}`);
    expect(await geometry()).toEqual(before);
    expect(first).toEqual(before);
    await expect(disks).toBeFocused();
  });
}

for (const viewport of viewports) {
  test.describe(`inventory layout at ${viewport.name}`, () => {
    test.setTimeout(180_000);
    test("row editing is discoverable without hovering", async ({ appPage: page }) => {
      await page.setViewportSize(viewport);
      await page.goto("/inventory/resources?entity=Sites");
      await expectRoutedPage(page);
      const actions = page.getByRole("table").getByRole("button", { name: /^(actions|действия):/i }).first();
      await actions.scrollIntoViewIfNeeded();
      await page.mouse.move(1, 1);
      const opacity = await actions.evaluate(element => {
        let effective = 1;
        for (let node: Element | null = element; node; node = node.parentElement) {
          effective *= Number.parseFloat(getComputedStyle(node).opacity);
        }
        return effective;
      });
      expect(opacity).toBe(1);
      const menu = await openActionsMenu(page, actions);
      await menu.getByRole("menuitem", { name: /^(edit|редактировать)$/i }).click();
      await expect(page).toHaveURL(/\/inventory\/resources\/Sites\/[^/]+\/edit/);
      await expect(page.getByTestId("entity-editor-page")).toBeVisible();
    });
    for (const category of inventoryCategories) {
      test(`${category.key} deep links expose one readable page`, async ({ appPage: page }) => {
        await page.setViewportSize(viewport);
        for (const entity of category.entities) {
          await test.step(entity, async () => {
            await page.goto(`/inventory/resources?entity=${encodeURIComponent(entity)}`);
            await expectRoutedPage(page);
            const main = page.locator("#main-content");
            await expect(page.locator('[data-slot="app-header"]').getByRole("heading", { level: 1 })).toHaveCount(1);
            await expect(main.getByRole("heading", { level: 1 })).toHaveCount(0);
            if (!isPseudoInventoryRailKey(entity)) {
              await expect(main.getByRole("table").first()).toBeVisible();
            }
            const geometry = await page.evaluate(() => ({
              width: document.documentElement.clientWidth,
              scrollWidth: document.documentElement.scrollWidth,
            }));
            expect(geometry.scrollWidth, `${entity} must not overflow the page`).toBeLessThanOrEqual(geometry.width + 1);
          });
        }
      });
    }
  });
}
