import { apiRequest, captureLayoutThemes, chooseSelectOption, expect, test } from "./fixtures";

const proof = process.env.PIPING_UI_PROOF_DIR;

for (const width of [1440, 320]) {
  test.describe(`demo recorder at ${width}px`, () => {
    test.use({ viewport: { width, height: 900 }, hasTouch: width === 320 });

    test("chooses a grid size and camera without connecting to a device", async ({ page }) => {
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      const input = width === 320 ? "tap" : "keyboard";
      await page.goto("/connections/devices/00000000-0000-4000-8001-000000000021?lang=en");
      await page.getByRole("button", { name: "Grid", exact: true }).press("Enter");
      const size = page.getByRole("combobox", { name: "Grid size", exact: true });
      await chooseSelectOption(size, "3×3", input);
      const cells = page.getByRole("combobox", { name: /^Cell channel / });
      await expect(cells).toHaveCount(9);
      const cell = page.getByRole("combobox", { name: "Cell channel 9", exact: true });
      await expect(cell).toHaveText("Empty");
      await chooseSelectOption(cell, "2 · Parking P1", input);
      await expect(cell).toHaveText("2 · Parking P1");
      await chooseSelectOption(cell, "Empty", input);
      await expect(cell).toHaveText("Empty");
      await size.press("ArrowDown");
      await expect(page.getByRole("option", { name: "3×3", exact: true })).toBeFocused();
      await captureLayoutThemes(page, proof, `demo-cctv-grid-${width}`);
      await page.keyboard.press("Escape");
      await expect(size).toBeFocused();

      await page.getByRole("tab", { name: "Archive", exact: true }).press("Enter");
      const camera = page.getByRole("combobox", { name: "Camera", exact: true });
      await chooseSelectOption(camera, "Parking P1", input);
      await expect(camera).toHaveText("Parking P1");
      const exportButton = page.getByRole("button", { name: "Export video…", exact: true });
      await exportButton.press("Enter");
      const exportDialog = page.getByRole("dialog", { name: "Export video", exact: true });
      const exportCamera = exportDialog.getByRole("combobox", { name: "Camera", exact: true });
      await chooseSelectOption(exportCamera, "Ch 2", input);
      await expect(exportCamera).toHaveText("Ch 2");
      await exportCamera.press("ArrowDown");
      await expect(page.getByRole("option", { name: "Ch 2", exact: true })).toBeFocused();
      await captureLayoutThemes(page, proof, `demo-cctv-export-${width}`);
      await page.keyboard.press("Escape");
      await expect(exportDialog).toBeVisible();
      await expect(exportCamera).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(exportButton).toBeFocused();
      await expect(camera).toHaveText("Parking P1");
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  });
}

for (const width of [1440, 320]) {
  test.describe(`demo catalogues at ${width}px`, () => {
    test.use({ viewport: { width, height: width === 320 ? 720 : 900 } });

    test("chooses webhook events and token permissions without saving", async ({ appPage: page }) => {
      const writes: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST" && ["/api/v1/webhooks", "/api/v1/user/settings/api-tokens"].includes(path)) writes.push(path);
      });

      await page.goto("/administration/webhooks?lang=en");
      await page.getByRole("button", { name: "Add webhook", exact: true }).click();
      const editor = page.getByRole("main");
      const editorHeading = editor.getByRole("heading", { name: "Add webhook", exact: true });
      await expect(editorHeading).toBeVisible();
      const allEvents = editor.getByRole("button", { name: /^All events/ });
      await expect(allEvents).toHaveAttribute("aria-pressed", "false");
      await allEvents.press("Enter");
      await expect(allEvents).toHaveAttribute("aria-pressed", "true");
      await allEvents.evaluate(element => element.scrollIntoView({ block: "center" }));
      await captureLayoutThemes(page, proof, `demo-webhook-events-${width}`);
      const group = editor.getByRole("button", { name: /^inventory\b/ });
      const created = editor.getByRole("checkbox", { name: "inventory.tenant.created" });
      await group.press("Enter");
      await expect(created).toHaveCount(0);
      await group.press("Space");
      await expect(created).toBeChecked();
      await editor.getByRole("button", { name: "Clear all", exact: true }).click();
      await expect(editor.getByPlaceholder(/Search events/i)).toBeFocused();
      await expect(allEvents).toHaveAttribute("aria-pressed", "false");
      await editor.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(editorHeading).toHaveCount(0);

      await page.goto("/user/settings/tokens/new?lang=en");
      const permissions = page.getByRole("group", { name: "Permissions", exact: true });
      const connectionScopes = permissions.getByRole("button", { name: /^Connections operator/ });
      await expect(connectionScopes).toBeVisible();
      await connectionScopes.press("Enter");
      await expect(connectionScopes).toHaveAttribute("aria-pressed", "true");
      await captureLayoutThemes(page, proof, `demo-token-permissions-${width}`);
      const live = permissions.getByRole("checkbox", { name: "CCTV live view cctv:view", exact: true });
      const recordings = permissions.getByRole("checkbox", { name: "CCTV recordings cctv:recordings", exact: true });
      await expect(live).toBeDisabled();
      await expect(recordings).toBeDisabled();
      await live.evaluate(element => element.scrollIntoView({ block: "center" }));
      await captureLayoutThemes(page, proof, `demo-token-cctv-${width}`);
      expect(writes).toEqual([]);
    });

    test("filters a draft preview without creating targets or runs", async ({ appPage: page }) => {
      const writes: string[] = [];
      const draftPreviewPath = "/api/v1/playbooks/target-sets/preview";
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST" && path.startsWith("/api/v1/playbooks/") && path !== draftPreviewPath) writes.push(path);
      });
      await page.goto("/playbooks/settings/target-sets/new?lang=en");
      const opener = page.getByRole("button", { name: "Matching hosts", exact: true });
      const preview = width === 320
        ? page.getByRole("dialog", { name: "Matching hosts", exact: true })
        : page.getByRole("complementary", { name: "Matching hosts", exact: true });
      if (width === 320) await opener.click();
      await expect(preview.getByText("web-prod-01", { exact: true })).toBeVisible();
      await expect(preview.getByText("fra-db-01", { exact: true })).toBeVisible();
      if (width === 320) {
        await page.keyboard.press("Escape");
        await expect(preview).toBeHidden();
      }

      await page.getByRole("button", { name: "Site", exact: true }).click();
      await page.getByRole("checkbox", { name: /^Amsterdam Edge:/ }).check();
      if (width === 320) await opener.click();
      await expect(preview.getByText("web-prod-01", { exact: true })).toBeVisible();
      await expect(preview.getByText("fra-db-01", { exact: true })).toHaveCount(0);
      await captureLayoutThemes(page, proof, `demo-target-preview-${width}`);

      const empty = await apiRequest(page, "POST", draftPreviewPath, { data: { selector: { status: ["offline"] } } });
      expect(empty.status()).toBe(200);
      expect(await empty.json()).toMatchObject({ items: [], total: 0, truncated: false });
      const connectionCheck = await apiRequest(page, "POST", draftPreviewPath, { data: { check_connections: true } });
      expect(connectionCheck.status()).toBe(501);
      expect(writes).toEqual([]);
    });

    test("pairs a provider entity with a local model without starting a sync", async ({ appPage: page }) => {
      const writes: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (request.method() !== "GET" && path.startsWith("/api/v1/sync/")) writes.push(path);
      });
      await page.goto("/inventory/sync/mappings/new?lang=en");
      const opener = page.getByRole("button", { name: "Add entity", exact: true });
      await opener.press("Enter");
      const dialog = page.getByRole("dialog");
      const source = dialog.getByRole("radio", { name: "dcim.devices" });
      const model = dialog.getByRole("combobox", { name: /target entity/i });
      await expect(model).toBeEnabled();
      await source.press("Space");
      await expect(model).toHaveText("devices");
      await model.click();
      await page.getByRole("option", { name: "sites" }).click();
      await source.press("Space");
      await expect(model).toHaveText("sites");
      await dialog.getByRole("textbox").fill("no-match");
      await expect(source).toHaveCount(0);
      await expect(dialog.getByText("dcim.devices")).toBeVisible();
      await captureLayoutThemes(page, proof, `demo-mapping-filter-${width}`);
      await model.press("Enter");
      await page.keyboard.press("Escape");
      await expect(model).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(opener).toBeFocused();
      expect(writes).toEqual([]);
    });

    test("shows the partial source declaration without inventing a first sync", async ({ appPage: page }) => {
      await page.goto("/inventory/sync?lang=en");
      if (width === 320) await page.getByText("NetBox production", { exact: true }).first().click();
      const entity = page.getByText("dcim.devices", { exact: true });
      await expect(entity).toBeVisible();
      await expect(page.getByText(/^Declaration coverage: partial/)).toBeVisible();
      await expect(page.getByText(/^Latest job\s*No jobs yet$/)).toBeVisible();
      await entity.evaluate(element => element.scrollIntoView({ block: "center" }));
      await captureLayoutThemes(page, proof, `demo-source-declaration-${width}`);
    });
  });
}
