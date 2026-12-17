import { captureLayoutThemes, expect, expectManagementCanvas, expectRoutedPage, test } from "./fixtures";

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 320, height: 720 },
]) {
  test(`shared field labels align controls with and without help actions: ${viewport.name}`, async ({ appPage: page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/inventory/templates/new?lang=en");
    await expectRoutedPage(page);
    const status = page.locator("#meta-status");
    const description = page.locator("#meta-description");
    await expect(status).toBeVisible();
    await expect(description).toBeVisible();
    if (viewport.width >= 640) {
      const statusBox = await status.boundingBox();
      const descriptionBox = await description.boundingBox();
      expect(statusBox).not.toBeNull();
      expect(descriptionBox).not.toBeNull();
      expect(Math.abs(statusBox!.y - descriptionBox!.y)).toBeLessThanOrEqual(1);
    }
    await expect(page.locator('[data-slot="form-field"] label button')).toHaveCount(0);
    const tabs = page.locator('[data-slot="tab-strip"]');
    const panel = page.getByRole("tabpanel");
    const tabBox = await tabs.boundingBox();
    const panelBox = await panel.boundingBox();
    expect(Math.abs(tabBox!.y + tabBox!.height - panelBox!.y)).toBeLessThanOrEqual(1);
    const geometry = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `field-labels-${viewport.name}`);
    const help = panel.getByRole("button", { name: /human-readable name/ });
    await help.focus();
    await expect(help).toBeFocused();
    await expect(page.getByRole("tooltip")).toContainText("human-readable name");
    await help.press("Enter");
    const explanation = page.getByRole("dialog", { name: /human-readable name/ });
    await expect(explanation).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(explanation).toBeHidden();
    await expect(help).toBeFocused();
    await expect(page.getByRole("tooltip")).toBeHidden();
    const tabItems = page.getByRole("tab");
    for (let index = 1; index < await tabItems.count(); index++) {
      await tabItems.nth(index).click();
      await expect(tabItems.nth(index)).toHaveAttribute("aria-selected", "true");
      await expect(page.getByRole("tabpanel")).toBeVisible();
    }
    await tabItems.first().click();
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await expect(status).toBeVisible();
    const zoomGeometry = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(zoomGeometry.scrollWidth).toBeLessThanOrEqual(zoomGeometry.width + 1);
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `field-labels-${viewport.name}-zoom`);
  });
  test(`ordinary connections browsing shares the canvas before opening a session: ${viewport.name}`, async ({ appPage: page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/connections?lang=en");
    await expectRoutedPage(page);
    await expectManagementCanvas(page);
    await expect(page.getByRole("textbox", { name: "Name, address, serial number…" })).toBeVisible();
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `connections-browser-${viewport.name}`);
  });
  test(`management families share one rendered canvas and section-navigation design: ${viewport.name}`, async ({ appPage: page }) => {
    test.setTimeout(180_000);
    await page.setViewportSize(viewport);
    for (const route of [
      "/inventory/templates", "/inventory/templates/new", "/inventory/custom-fields",
      "/inventory/resources?entity=Sites", "/connections/config", "/connections/proxies",
      "/observability", "/playbooks/catalog", "/playbooks/projects/new", "/access-control",
      "/user/settings", "/administration/settings", "/administration/backup",
      "/administration/license", "/administration/webhooks", "/administration/branding",
    ]) {
      await test.step(route, async () => {
        await page.goto(route);
        await expectRoutedPage(page);
        await expectManagementCanvas(page);
        await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR,
          `${route.slice(1).replaceAll(/[/?=&]/g, "-")}-${viewport.name}`);
      });
    }
  });
  test(`map shares the Workspace shell heading: ${viewport.name}`, async ({ appPage: page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/connections?lang=en");
    await expectRoutedPage(page);
    await page.getByRole("group", { name: "Workspace view" }).getByRole("button", { name: "Map" }).click();
    await expect(page.locator('[data-slot="app-header"]').getByRole("heading", { level: 1 })).toHaveText(/Connections Workspace|Рабочее пространство/i);
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveCount(0);
    const unplaced = page.getByRole("button", { name: "Unplaced targets (2)" });
    await unplaced.click();
    const missingList = page.getByRole("complementary", { name: "Targets by site" })
      .getByRole("list", { name: "Location targets" });
    const target = missingList.getByRole("button", { name: /app-node-02/ });
    await expect(target).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(missingList).toBeHidden();
    await expect(unplaced).toBeFocused();
    await unplaced.click();
    await target.click();
    await expect(page.getByRole("heading", { name: "app-node-02", exact: true })).toBeVisible();
    const geometry = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
  });
  test(`inventory search and entity navigation remain usable in the shared toolbar: ${viewport.name}`, async ({ appPage: page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/inventory/resources?entity=Sites&lang=en");
    await expectRoutedPage(page);
    const header = page.locator('[data-slot="app-header"]');
    await expect(header.getByRole("heading", { level: 1 })).toHaveCount(1);
    await expect(page.getByRole("main").getByRole("heading", { level: 1 })).toHaveCount(0);
    const search = page.getByRole("textbox", { name: /Search Sites/i });
    const dcim = page.getByRole("navigation", { name: "DCIM" });
    await expect(dcim.getByRole("link", { name: /^Sites\b/ })).toHaveAttribute("aria-current", "page");
    await expect(search).toBeVisible();
    await search.fill("Amsterdam");
    const table = page.getByRole("table");
    await expect(table.getByText("Amsterdam Edge", { exact: true })).toBeVisible();
    await expect(table.getByText("Frankfurt DC", { exact: true })).toHaveCount(0);
    await expect(search).toHaveValue("Amsterdam");
    const locations = dcim.getByRole("link", { name: /^Locations\b/ });
    await locations.click();
    await expect(locations).toHaveAttribute("aria-current", "page");
    await expect(page).toHaveURL(/entity=Locations/);
    const geometry = await page.evaluate(() => ({ width: document.documentElement.clientWidth, scrollWidth: document.documentElement.scrollWidth }));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
  });
}
