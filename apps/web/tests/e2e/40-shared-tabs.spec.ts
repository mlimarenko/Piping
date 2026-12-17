import { captureLayoutThemes, collectConsoleErrors, expect, test } from "./fixtures";

for (const width of [1280, 320]) {
  test(`inspector tabs reveal keyboard selection at ${width}px`, async ({ page }) => {
    const consoleErrors = collectConsoleErrors(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/observability?tab=inspector-metrics&view=external-targets");

    const tablist = page.getByRole("tablist", { name: /observability|наблюдаемость/i });
    const first = tablist.getByRole("tab").first();
    const last = tablist.getByRole("tab").last();
    await expect(last).toHaveAttribute("aria-selected", "true");

    const tabFits = (tab: typeof last) => tab.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const viewport = element.closest("[data-tabs-viewport]")?.getBoundingClientRect();
      return Boolean(viewport && bounds.left >= viewport.left - 1 && bounds.right <= viewport.right + 1);
    });
    await expect.poll(() => tabFits(last)).toBe(true);

    await last.press("Home");
    await expect(first).toBeFocused();
    await expect(first).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => tabFits(first)).toBe(true);
    await first.press("End");
    await expect(last).toBeFocused();
    await expect(last).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tabpanel")).toHaveAttribute("id", (await last.getAttribute("aria-controls"))!);
    await expect.poll(() => tabFits(last)).toBe(true);

    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    expect(consoleErrors()).toEqual([]);
    await captureLayoutThemes(page, process.env.PWA189_PROOF_DIR, `shared-tabs-${width}`);
  });
}

for (const width of [1280, 320]) {
  test(`route links keep one current item and reveal keyboard focus at ${width}px`, async ({ page }) => {
    const consoleErrors = collectConsoleErrors(page);
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/observability?tab=inspector-metrics&view=external-targets");

    const nav = page.getByRole("navigation", { name: /observability|наблюдаемость/i });
    const active = nav.locator('[aria-current="page"]');
    await expect(active).toHaveCount(1);
    const linkFits = (link: typeof active) => link.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const strip = element.closest('[data-slot="section-links"]')?.getBoundingClientRect();
      return Boolean(strip && bounds.left >= strip.left - 1 && bounds.right <= strip.right + 1);
    });
    await expect.poll(() => linkFits(active)).toBe(true);

    const first = nav.locator('[data-slot="section-link"]').first();
    await first.focus();
    await expect.poll(() => linkFits(first)).toBe(true);
    await expect(active).toHaveCount(1);

    const coverage = nav.getByRole("link", { name: /coverage|покрытие/i });
    await coverage.click();
    await expect(page).toHaveURL(/[?&]tab=coverage/);
    await expect(coverage).toHaveAttribute("aria-current", "page");
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    await expect.poll(() => linkFits(coverage)).toBe(true);

    await page.goBack();
    await expect(page).toHaveURL(/tab=inspector-metrics/);
    await expect(page).toHaveURL(/view=external-targets/);
    await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    expect(consoleErrors()).toEqual([]);
    await captureLayoutThemes(page, process.env.PWA189_PROOF_DIR, `section-links-${width}`);
  });
}

test.describe("touch reveal", () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 900 } });

  test("keeps the long title and the selected folder readable at double text size", async ({ page }) => {
    await page.goto("/inventory/custom-fields?lang=ru");
    const heading = page.getByRole("heading", { name: "Пользовательские поля", level: 1 });
    await expect(heading).toBeVisible();
    await page.addStyleTag({ content: "html { font-size: 200% !important }" });
    await page.evaluate(() => document.fonts.ready.then(() => null));
    const firstWordLines = await heading.evaluate(title => {
      const word = document.createRange();
      word.setStart(title.firstChild!, 0);
      word.setEnd(title.firstChild!, title.textContent.indexOf(" "));
      return word.getClientRects().length;
    });
    expect(firstWordLines).toBe(1);
    const first = page.getByRole("tab", { name: "Определения", exact: true });
    const second = page.getByRole("tab", { name: "Наборы значений", exact: true });
    await expect(first).toHaveAttribute("aria-selected", "true");
    await expect(second).toBeInViewport();
    await first.press("ArrowRight");
    await expect(second).toBeFocused();
    await expect(second).toHaveAttribute("aria-selected", "true");
    await expect(second).toBeInViewport({ ratio: 1 });
    await expect(second.getByText("Наборы значений")).toHaveCSS("opacity", "1");
    await second.press("Home");
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport({ ratio: 1 });
    await expect(first.getByText("Определения")).toHaveCSS("opacity", "1");
    await captureLayoutThemes(page, process.env.PWA189_PROOF_DIR, "custom-fields-zoom-320");
  });

  test("keeps history visible when text zoom removes the paging buttons", async ({ page }) => {
    await page.goto("/playbooks/runs?lang=ru");
    const nav = page.getByRole("navigation", { name: "Разделы плейбуков" });
    const current = nav.getByRole("link", { name: "История", exact: true });
    await expect(current).toHaveAttribute("aria-current", "page");
    await expect(current).toBeInViewport({ ratio: 1 });
    await page.addStyleTag({ content: "html { font-size: 200% !important }" });
    await expect(page.getByRole("button", { name: "Прокрутить вкладки влево" })).toHaveCount(0);
    await expect(current).toBeInViewport({ ratio: 1 });
    await expect(current.getByText("История")).toHaveCSS("opacity", "1");
    await captureLayoutThemes(page, process.env.PWA189_PROOF_DIR, "history-zoom-320");
  });

  test("pages through links without navigating and releases the space when they fit", async ({ page }) => {
    await page.goto("/playbooks/catalog?lang=en");
    const nav = page.getByRole("navigation", { name: "Playbook sections" });
    const strip = page.locator('[data-slot="tab-strip"]').filter({ has: nav });
    const previous = strip.getByRole("button", { name: "Scroll tabs left" });
    const next = strip.getByRole("button", { name: "Scroll tabs right" });
    await expect(previous).toBeDisabled();
    const start = await next.boundingBox();
    expect(start?.width).toBeGreaterThanOrEqual(44);
    await next.tap();
    await expect(previous).toBeEnabled();
    await expect(nav.getByRole("link", { name: "Settings" })).toBeInViewport({ ratio: 1 });
    expect((await next.boundingBox())?.x).toBe(start?.x);
    await previous.press("Enter");
    await expect(previous).toBeDisabled();
    await expect(previous).toBeFocused();
    const catalog = nav.getByRole("link", { name: "Catalog" });
    await expect(catalog).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Tab");
    await expect(catalog).toBeFocused();
    await next.press("Space");
    await expect(next).toBeDisabled();
    await expect(next).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(next).toBeFocused();
    await expect(page).toHaveURL(/\/playbooks\/catalog\?lang=en$/);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(strip.getByRole("button")).toHaveCount(0);
    await expect(catalog).toBeFocused();
  });

  test("tapping a clipped tab selects it and brings it fully into view", async ({ page }) => {
    const consoleErrors = collectConsoleErrors(page);
    await page.goto("/observability?tab=inspector-metrics&view=external-targets");

    const tablist = page.getByRole("tablist", { name: /observability|наблюдаемость/i });
    const viewport = tablist.locator("xpath=..");
    const tabs = tablist.getByRole("tab");
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => viewport.evaluate(element => element.scrollLeft)).toBeGreaterThan(0);

    const clipped = tabs.nth((await tabs.count()) - 2);
    const clippedBox = await clipped.boundingBox();
    const viewportBox = await viewport.boundingBox();
    expect(clippedBox && viewportBox).toBeTruthy();
    if (clippedBox && viewportBox) {
      await page.touchscreen.tap(
        Math.max(viewportBox.x + 8, clippedBox.x + 8),
        clippedBox.y + clippedBox.height / 2,
      );
    }

    await expect(clipped).toHaveAttribute("aria-selected", "true");
    await expect(tablist.getByRole("tab", { selected: true })).toHaveCount(1);
    await expect.poll(() => clipped.evaluate(element => {
      const bounds = element.getBoundingClientRect();
      const viewportElement = element.closest("[data-tabs-viewport]")?.getBoundingClientRect();
      return Boolean(viewportElement && bounds.left >= viewportElement.left - 1 && bounds.right <= viewportElement.right + 1);
    })).toBe(true);

    // A swipe can leave too little room for a label, but the exposed tab still accepts a tap.
    const edge = tabs.nth(1);
    const point = await edge.evaluate(tab => {
      const rail = tab.closest<HTMLElement>("[data-tabs-viewport]")!;
      const bounds = rail.getBoundingClientRect();
      rail.scrollLeft += tab.getBoundingClientRect().right - bounds.left - 32;
      return { x: bounds.left + 16, y: bounds.top + bounds.height / 2 };
    });
    await expect(edge).toHaveAttribute("data-clipped", "sliver");
    await page.touchscreen.tap(point.x, point.y);
    await expect(edge).toHaveAttribute("aria-selected", "true");
    await expect(edge).toBeInViewport({ ratio: 1 });
    await expect(edge).not.toHaveAttribute("data-clipped");

    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
    expect(consoleErrors()).toEqual([]);
    await captureLayoutThemes(page, process.env.PWA189_PROOF_DIR, "shared-tabs-touch-320");
  });
});
