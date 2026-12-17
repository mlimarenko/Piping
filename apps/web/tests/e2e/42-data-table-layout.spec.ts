import { apiRequest, expect, test } from "./fixtures";

test("selects only connections matching the displayed metric filter", async ({ page }) => {
  await page.goto("/connections?view=table&lang=en");
  await page.getByRole("button", { name: "Table", exact: true }).click();
  await page.getByRole("button", { name: "Filter: CPU utilization", exact: true }).press("Enter");
  await page.getByRole("checkbox", { name: /^43%/ }).press("Space");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Catalogue view and actions" }).press("Enter");
  await page.getByRole("menuitem", { name: "Select hosts for job launch" }).press("Enter");
  const grid = page.locator('[data-table-id="connections.targets.desktop"]');
  await expect(grid.locator("tbody tr")).toHaveCount(1);
  await page.getByRole("button", { name: "Select all matches" }).press("Enter");
  await expect(grid.getByRole("checkbox", { name: "Select row web-prod-01" })).toBeChecked();
  await expect(page.getByRole("main").getByText("1 selected", { exact: true })).toBeVisible();
});

test.describe("short table panels", () => {
  test.use({ viewport: { width: 320, height: 640 }, hasTouch: true });

  for (const [path, name] of [
    ["/inventory/sync", "NetBox production"],
    ["/inventory/sync/mappings", "Synthetic inventory pull"],
    ["/connections?view=table", "nvr-ams-01"],
  ] as const) {
    test(`exposes a complete row action below the sticky header on ${path}`, async ({ page }, info) => {
      await page.goto(`${path}${path.includes("?") ? "&" : "?"}lang=en`);
      if (path.startsWith("/connections")) await page.getByRole("button", { name: "Table", exact: true }).click();
      const scroll = page.locator("[data-table-scroll-viewport]").first();
      const action = scroll.locator("[data-row-action]").filter({ hasText: name });
      await expect(action).toBeVisible();
      await page.addStyleTag({ content: "html { font-size: 200% !important }" });
      await page.evaluate(() => document.fonts.ready.then(() => null));
      await scroll.focus();
      await page.keyboard.press("Tab");
      await action.focus();
      await expect(action).toBeFocused();
      await expect(action).toBeInViewport({ ratio: 1 });
      const header = (await scroll.locator("thead").boundingBox())!;
      expect((await action.boundingBox())!.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
      expect(await action.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: info.outputPath("row-focus.png"), animations: "disabled" });
    });
  }
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 320, height: 760 }]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${viewport.width}px ${colorScheme}`, () => {
      test.use({ viewport, colorScheme, hasTouch: viewport.width === 320 });

      test("keeps a resized pinned column visible while the inventory scrolls", async ({ page }, info) => {
        await page.goto("/inventory/resources?entity=Devices&lang=en");
        const tableId = "inventory.Devices";
        const grid = page.locator(`[data-table-id="${tableId}"]`);
        const head = grid.locator('th[data-column-key="status"]');
        const getOrder = () => grid.locator("th[data-column-key]").evaluateAll(headers =>
          headers.map(header => header.getAttribute("data-column-key")));
        await expect(head).toBeVisible();
        await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${colorScheme}\\b`));
        const initialOrder = await getOrder();
        const columnButton = grid.getByRole("button", { name: "Columns", exact: true });
        await columnButton.press("Enter");
        const settings = page.locator(`[data-column-settings-content][data-column-settings-table-id="${tableId}"]`);
        await expect(settings).toBeVisible();
        await settings.getByRole("button", { name: "Arrange columns" }).press("Enter");

        const move = settings.getByRole("button", { name: "Move Status up" });
        await move.press("Enter");
        await expect.poll(async () => (await getOrder()).indexOf("status")).toBe(initialOrder.indexOf("status") - 1);
        const statusActions = settings.locator('[data-column-settings-key="status"]').locator("xpath=..");
        await expect(statusActions.locator("[data-column-move]:focus")).toHaveCount(1);

        const statusWidth = settings.getByRole("spinbutton", { name: "Width of Status in pixels" });
        await statusWidth.fill("140");
        await statusWidth.press("Enter");
        await expect(statusWidth).toBeFocused();
        await expect(head).toHaveCSS("width", "140px");
        const nameWidth = settings.getByRole("spinbutton", { name: "Width of Name in pixels" });
        await nameWidth.fill("800");
        await nameWidth.press("Enter");
        const pin = settings.getByRole("button", { name: "Pin Status" });
        if (viewport.width === 320) await pin.tap();
        else await pin.press("Enter");
        await expect(pin).toHaveAttribute("aria-pressed", "true");
        await page.screenshot({ path: info.outputPath("columns.png"), animations: "disabled" });

        await expect.poll(async () => {
          const response = await apiRequest(page, "GET", "/api/v1/settings/effective/table.column_visibility");
          return response.ok() ? response.json() : null;
        }).toMatchObject({ value: { [tableId]: { widths: { status: 140, name: 800 }, pinned: ["status"] } } });

        await page.keyboard.press("Escape");
        await expect(settings).toBeHidden();
        await expect(columnButton).toBeFocused();
        await expect(head).toHaveCSS("position", "sticky");

        const scroll = grid.locator("[data-table-scroll-viewport]");
        const unpinned = grid.locator('th[data-column-key="name"]');
        const unpinnedBefore = (await unpinned.boundingBox())!.x;
        const geometry = await scroll.evaluate(element => {
          element.scrollLeft = element.scrollWidth;
          return { offset: element.scrollLeft, viewportLeft: element.getBoundingClientRect().left + element.clientLeft,
            wholePage: document.documentElement.scrollWidth - innerWidth };
        });
        expect(geometry.offset).toBeGreaterThan(0);
        expect(geometry.wholePage).toBeLessThanOrEqual(1);
        // The unpinned selection checkbox can scroll away before the pinned column meets the edge.
        expect(Math.abs((await head.boundingBox())!.x - geometry.viewportLeft)).toBeLessThanOrEqual(1);
        expect((await unpinned.boundingBox())!.x).toBeLessThan(unpinnedBefore);
        await page.screenshot({ path: info.outputPath("pinned-results.png"), animations: "disabled" });

        const opener = grid.getByRole("button", { name: "Inspect web-prod-01", exact: true });
        await page.keyboard.press("Tab");
        await opener.focus();
        await expect(opener).toBeInViewport({ ratio: 1 });
        const pinned = (await head.boundingBox())!;
        expect((await opener.boundingBox())!.x).toBeGreaterThanOrEqual(pinned.x + pinned.width - 1);
        await page.screenshot({ path: info.outputPath("pinned-focus.png"), animations: "disabled" });
      });

      test("keeps the name and selection separate at double text size", async ({ page }, info) => {
        await page.goto("/inventory/resources?entity=Sites&lang=en");
        const opener = page.getByRole("button", { name: "Inspect Amsterdam Edge", exact: true });
        await expect(opener).toBeVisible();
        await page.addStyleTag({ content: "html { font-size: 200% !important }" });
        await page.evaluate(() => document.fonts.ready.then(() => null));
        const selection = page.getByRole("row").filter({ has: opener }).getByRole("checkbox");
        await selection.press("Tab");
        await expect(opener).toBeFocused();
        await expect(opener).toBeInViewport({ ratio: 1 });
        expect(await opener.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
        await expect(selection).not.toBeChecked();
        await page.screenshot({ path: info.outputPath("zoomed-name.png"), animations: "disabled" });
        const check = (await selection.boundingBox())!;
        const name = (await opener.boundingBox())!;
        expect(check.x + check.width).toBeLessThanOrEqual(name.x);
        const position = { x: check.width - 2, y: check.height - 2 };
        if (viewport.width === 320) {
          expect(Math.min(check.width, check.height, name.width, name.height)).toBeGreaterThanOrEqual(44);
          await selection.tap({ position });
        } else {
          await selection.click({ position });
        }
        await expect(selection).toBeChecked();
        await expect(opener).toHaveAttribute("aria-expanded", "false");
        await opener.press("Enter");
        await expect(page.getByRole("heading", { name: "Amsterdam Edge", exact: true })).toBeFocused();
        await page.goBack();
        await expect(opener).toBeFocused();
        await expect(opener).toBeInViewport({ ratio: 1 });
        await expect(selection).toBeChecked();
      });

      test("keeps list actions in view and exports only the selected site", async ({ page }, info) => {
        await page.goto("/inventory/resources?entity=Sites&lang=en");
        const grid = page.locator('[data-table-id="inventory.Sites"]');
        const row = grid.getByRole("row").filter({ hasText: "Amsterdam Edge" });
        await row.getByRole("checkbox").press("Space");
        await page.addStyleTag({ content: "html { font-size: 200% !important }" });
        const actions = grid.getByRole("button", { name: "List actions" });
        await actions.press("Enter");
        const menu = page.getByRole("menu");
        await expect(menu).toBeInViewport({ ratio: 1 });
        await page.screenshot({ path: info.outputPath("list-actions.png"), animations: "disabled" });
        await menu.getByRole("menuitem", { name: "Export" }).press("Enter");
        const dialog = page.getByRole("dialog", { name: "Export inventory" });
        await expect(dialog.getByRole("radio", { name: "Selected rows (1)" })).toBeChecked();
        await dialog.getByRole("radio", { name: /JSON/ }).press("Space");
        const download = page.waitForEvent("download");
        await dialog.getByRole("button", { name: "Download" }).press("Enter");
        const file = await download;
        const response = await (await file.createReadStream()).toArray();
        const result = JSON.parse(Buffer.concat(response).toString());
        expect(result).toMatchObject({ scope: "selection", exported_count: 1, items: [{ name: "Amsterdam Edge" }] });
        await expect(actions).toBeFocused();
        await expect(row.getByRole("checkbox")).toBeChecked();
      });

      test("adds a site bookmark and removes it from the list without opening the row", async ({ page }) => {
        await page.goto("/inventory/resources?entity=Sites&lang=en");
        await page.getByRole("button", { name: "Inspect Amsterdam Edge" }).press("Enter");
        await page.getByRole("link", { name: "View", exact: true }).click();
        await page.getByRole("button", { name: "Bookmark", exact: true }).click();
        await expect(page.getByRole("button", { name: "Bookmarked", exact: true })).toHaveAttribute("aria-pressed", "true");
        await page.goBack();
        await expect(page.getByRole("heading", { name: "Amsterdam Edge", exact: true })).toBeVisible();
        await page.goBack();
        const actions = page.getByRole("button", { name: "List actions" });
        await actions.press("Enter");
        await page.getByRole("menuitem", { name: "Bookmarks" }).press("Enter");
        const dialog = page.getByRole("dialog", { name: "Bookmarks" });
        await expect(dialog.getByRole("heading", { name: "Bookmarks" })).toBeFocused();
        await expect(dialog.getByRole("link", { name: "Amsterdam Edge" })).toBeVisible();
        await dialog.getByRole("button", { name: "Remove bookmark Amsterdam Edge" }).press("Enter");
        await expect(dialog.getByText("No private bookmarks yet.")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(actions).toBeFocused();
        expect(new URL(page.url()).searchParams.has("resource")).toBe(false);
      });

      test("returns from the inspector with the same filters, selection and focus", async ({ page }, info) => {
        await page.goto("/inventory/resources?entity=Devices&q=web&f.status=active&lang=en");
        const opener = page.getByRole("button", { name: "Inspect web-prod-01", exact: true });
        await expect(opener).toBeVisible();
        const selection = page.getByRole("row").filter({ has: opener }).getByRole("checkbox");
        await selection.press("Space");
        await expect(selection).toBeChecked();
        await opener.press("Enter");
        const inspector = page.getByRole("dialog", { name: "web-prod-01", exact: true })
          .or(page.getByRole("complementary", { name: "web-prod-01", exact: true }));
        await expect(inspector.getByRole("heading", { name: "web-prod-01" })).toBeFocused();
        await expect(inspector.locator("dl dt").first()).toBeVisible();
        await expect(inspector.getByRole("link", { name: "View", exact: true })).toBeVisible();
        expect(new URL(page.url()).searchParams.get("q")).toBe("web");
        expect(new URL(page.url()).searchParams.get("resource")).toBeTruthy();
        await page.screenshot({ path: info.outputPath("resource-inspector.png"), animations: "disabled" });

        await page.goBack();
        await expect(inspector).toBeHidden();
        await expect(opener).toBeFocused();
        await expect(selection).toBeChecked();
        expect(new URL(page.url()).searchParams.get("q")).toBe("web");
        expect(new URL(page.url()).searchParams.get("f.status")).toBe("active");
        expect(new URL(page.url()).searchParams.has("resource")).toBe(false);
      });

      test("applies ordering, dismisses one layer at a time and returns from target set creation", async ({ page }) => {
        await page.goto("/inventory/resources?entity=Devices&lang=en&f.status=active");
        const grid = page.locator('[data-table-id="inventory.Devices"]');
        const names = grid.locator("tbody [data-row-action]");
        await expect(names.first()).toBeVisible();
        const ascending = await names.allTextContents();
        expect(ascending.length).toBeGreaterThan(1);
        expect(ascending).toEqual([...ascending].sort((a, b) => a.localeCompare(b)));
        const actions = grid.getByRole("button", { name: "List actions" });
        await actions.press("Enter");
        await page.getByRole("menuitem", { name: "Ordering" }).press("Enter");
        const dialog = page.getByRole("dialog", { name: "Ordering" });
        const field = dialog.getByRole("combobox", { name: "Field 1" });
        await field.press("Enter");
        await expect(page.getByRole("listbox")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(field).toBeFocused();
        await dialog.getByRole("button", { name: "Direction 1" }).press("Enter");
        await page.keyboard.press("Escape");
        await expect(actions).toBeFocused();
        const descending = [...ascending].reverse();
        await expect(names).toHaveText(descending);
        const returnUrl = page.url();
        await actions.press("Enter");
        await page.getByRole("menuitem", { name: "Save as target set" }).press("Enter");
        await expect(page.getByRole("heading", { name: "Create target set" })).toBeVisible();
        await page.getByRole("button", { name: "Cancel", exact: true }).press("Enter");
        await expect(page).toHaveURL(returnUrl);
        await expect(actions).toBeFocused();
        await expect(names).toHaveText(descending);
      });
    });
  }
}
