import { captureLayoutThemes, expect, test } from "./fixtures";

const DB = "db-primary-01";
const DB_ID = "00000000-0000-4000-8001-000000000002";

for (const width of [320, 1440]) test(`a resolved endpoint opens its inventory card and Back restores the flow at ${width}`, async ({ appPage: page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  await page.getByRole("textbox", { name: "Find object" }).fill(DB);
  await page.getByRole("button", { name: /^db-primary-01 · / }).press("Enter");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  await diagram.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows" }).click();
  await diagram.getByRole("button", { name: "Inspect Legacy replication 1" }).click();
  const detail = page.getByRole(width === 320 ? "dialog" : "complementary", { name: "Legacy replication 1" });
  const source = detail.getByRole("region", { name: "Sources" });
  await source.getByLabel(`Addresses and members of ${DB}`).click();
  await expect(source).toContainText("192.0.2.21/32");
  const flowUrl = page.url();
  const link = source.getByRole("link", { name: `Open the inventory record for ${DB}` });
  await expect(link).toHaveAttribute("href", new RegExp(`^/inventory/resources/Devices/${DB_ID}\\?return=`));
  await expect(link).toHaveCSS("text-decoration-line", /underline/);
  expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await source.getByLabel(`Addresses and members of ${DB}`).focus();
  await page.keyboard.press("Tab");
  await expect(link).toBeFocused();
  expect(await link.evaluate(element => {
    const style = getComputedStyle(element);
    return element.matches(":focus-visible") && (style.outlineStyle !== "none" || style.boxShadow !== "none");
  })).toBe(true);
  await captureLayoutThemes(page, testInfo.outputDir, `endpoint-link-${width}`);
  await link.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: DB })).toBeVisible();
  await page.getByRole("link", { name: "Back" }).press("Enter");
  await expect(page).toHaveURL(flowUrl);
  await expect(detail).toBeVisible();
  if (width === 320) await detail.getByRole("button", { name: "Close" }).click();
  await expect(diagram.getByRole("button", { name: `Highlight connections for ${DB}` })).toHaveAttribute("aria-pressed", "true");
});

for (const status of [403, 404]) test(`an inventory record returning ${status} has no link`, async ({ appPage: page }) => {
  await page.addInitScript(({ id, status }) => {
    const native = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input : new Request(input, init);
      if (new URL(request.url).pathname === `/api/v1/inventory/devices/${id}`) {
        document.documentElement.dataset.inventoryDenied = "true";
        return Response.json({ detail: "Unavailable" }, { status });
      }
      return native(input, init);
    };
  }, { id: DB_ID, status });
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  await page.getByRole("textbox", { name: "Find object" }).fill(DB);
  await page.getByRole("button", { name: /^db-primary-01 · / }).press("Enter");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  await diagram.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows" }).click();
  await diagram.getByRole("button", { name: "Inspect Legacy replication 1" }).click();
  const source = page.getByRole("complementary", { name: "Legacy replication 1" }).getByRole("region", { name: "Sources" });
  await source.getByLabel(`Addresses and members of ${DB}`).click();
  await expect(page.locator("html")).toHaveAttribute("data-inventory-denied", "true");
  await expect(source).toContainText("192.0.2.21/32");
  await expect(source.getByRole("link", { name: /Open the inventory record/ })).toHaveCount(0);
});

test("VM links to its own confirmed inventory record", async ({ appPage: page }) => {
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  await page.getByRole("textbox", { name: "Find object" }).fill("app-node-02");
  await page.getByRole("button", { name: /^app-node-02 · / }).press("Enter");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  await diagram.getByRole("button", { name: "Inspect Application database 1" }).click();
  const source = page.getByRole("complementary", { name: "Application database 1" }).getByRole("region", { name: "Sources" });
  await source.getByLabel("Addresses and members of app-node-02").press("Enter");
  await expect(source).toContainText("192.0.2.32/32");
  const link = source.getByRole("link", { name: "Open the inventory record for app-node-02" });
  await expect(link).toHaveAttribute("href", /^\/inventory\/resources\/Virtual%20Machines\/00000000-0000-4000-8001-000000000003\?return=/);
  await link.press("Enter");
  await expect(page.getByRole("heading", { level: 1, name: "app-node-02" })).toBeVisible();
});
