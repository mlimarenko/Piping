import { expect, test } from "./fixtures";

test("selected object retains its connections and inspector returns focus", async ({ appPage: page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  await page.getByRole("textbox", { name: "Find object" }).fill("db-primary-01");
  await page.getByRole("button", { name: /^db-primary-01 · / }).press("Enter");
  const centre = diagram.getByRole("button", { name: "Highlight connections for db-primary-01" });
  await expect(centre).toHaveAttribute("aria-pressed", "true");
  await expect(centre).toBeFocused();
  await diagram.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows" }).click();
  const opener = diagram.getByRole("button", { name: "Inspect Legacy replication 1" });
  await expect(opener).toContainText("5432");
  await opener.click();
  const detail = page.getByRole("complementary", { name: "Legacy replication 1" });
  await expect(detail).toBeVisible();
  await expect(detail).toContainText("db-primary-01");
  await detail.getByRole("button", { name: "Close" }).click();
  await expect(detail).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect(centre).toHaveAttribute("aria-pressed", "true");
});

test("aggregate and wildcard endpoints retain their resolved information without false links", async ({ appPage: page }) => {
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  const find = page.getByRole("textbox", { name: "Find object" });
  await find.fill("Web fleet");
  await page.getByRole("button", { name: /^Web fleet · / }).press("Enter");
  await diagram.getByRole("button", { name: "Inspect Web fleet ingress 1" }).click();
  const group = page.getByRole("complementary", { name: "Web fleet ingress 1" });
  const destinations = group.getByRole("region", { name: "Destinations" });
  await destinations.getByLabel("Addresses and members of Web fleet").press("Enter");
  await expect(destinations).toContainText("web-prod-01");
  await expect(destinations).toContainText("app-node-02");
  await expect(destinations.getByRole("link", { name: /Open the inventory record/ })).toHaveCount(0);
  const memberName = destinations.getByRole("list", { name: "Web fleet member hosts" }).getByText("web-prod-01", { exact: true });
  await expect(memberName).not.toHaveAttribute("tabindex");
  await memberName.hover();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await destinations.getByRole("list", { name: "Web fleet member hosts" }).focus();
  await page.keyboard.press("Tab");
  await expect(destinations.getByText("ID", { exact: true })).toBeFocused();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await destinations.getByText("ID", { exact: true }).press("Enter");
  await expect(destinations).toContainText("00000000-0000-4000-8001-000000000001");
  await group.getByRole("button", { name: "Close" }).click();
  await find.fill("Internet");
  await page.getByRole("button", { name: /^Internet \/ any IP · / }).press("Enter");
  await diagram.getByRole("button", { name: "Inspect Package downloads 1" }).click();
  const wildcard = page.getByRole("complementary", { name: "Package downloads 1" }).getByRole("region", { name: "Destinations" });
  await wildcard.getByLabel("Addresses and members of Internet / any IP").press("Enter");
  await expect(wildcard).toContainText("IP wildcard, not an inventory group. No concrete member hosts.");
  await expect(wildcard.getByRole("link", { name: /Open the inventory record/ })).toHaveCount(0);
});

test("a late answer for the previous node cannot replace the current endpoint", async ({ appPage: page }) => {
  await page.addInitScript(dbId => {
    const native = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input.clone() : new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/inventory/dataflows/endpoint-resolution")) {
        const body = await request.clone().json().catch(() => ({})) as { object_id?: string };
        if (body.object_id === dbId) {
          const response = await native(input, init);
          document.documentElement.dataset.delayedResolution = "waiting";
          await new Promise<void>(resolve => document.addEventListener("release-resolution", () => resolve(), { once: true }));
          document.documentElement.dataset.delayedResolution = "released";
          return response;
        }
      }
      return native(input, init);
    };
  }, "00000000-0000-4000-8001-000000000002");
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  const find = page.getByRole("textbox", { name: "Find object" });
  await find.fill("db-primary-01");
  await page.getByRole("button", { name: /^db-primary-01 · / }).press("Enter");
  await diagram.getByRole("button", { name: "Inspect Legacy replication 1" }).click();
  const old = page.getByRole("complementary", { name: "Legacy replication 1" });
  await old.getByRole("region", { name: "Sources" }).getByLabel("Addresses and members of db-primary-01").press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-delayed-resolution", "waiting");
  await old.getByRole("button", { name: "Close" }).click();
  await find.fill("Web fleet");
  await page.getByRole("button", { name: /^Web fleet · / }).press("Enter");
  await diagram.getByRole("button", { name: "Inspect Web fleet ingress 1" }).click();
  const current = page.getByRole("complementary", { name: "Web fleet ingress 1" }).getByRole("region", { name: "Destinations" });
  await current.getByLabel("Addresses and members of Web fleet").press("Enter");
  await expect(current).toContainText("web-prod-01");
  await page.evaluate(() => document.dispatchEvent(new Event("release-resolution")));
  await expect(page.locator("html")).toHaveAttribute("data-delayed-resolution", "released");
  await expect(current).toContainText("web-prod-01");
  await expect(current).not.toContainText("192.0.2.21/32");
  await expect(current.getByRole("link", { name: /Open the inventory record/ })).toHaveCount(0);
});

test("a reopened resolution hides cached rows until the current denial", async ({ appPage: page }) => {
  await page.addInitScript(dbId => {
    const native = window.fetch.bind(window);
    let calls = 0;
    window.fetch = async (input, init) => {
      const request = input instanceof Request ? input.clone() : new Request(input, init);
      if (new URL(request.url).pathname.endsWith("/inventory/dataflows/endpoint-resolution")) {
        const body = await request.clone().json().catch(() => ({})) as { object_id?: string };
        if (body.object_id === dbId && ++calls > 1) {
          document.documentElement.dataset.repeatResolution = "waiting";
          await new Promise<void>(resolve => document.addEventListener("deny-resolution", () => resolve(), { once: true }));
          return Response.json({ detail: "forbidden" }, { status: 403 });
        }
      }
      return native(input, init);
    };
  }, "00000000-0000-4000-8001-000000000002");
  await page.goto("/inventory/dataflows?lang=en&view=topology");
  await page.getByRole("textbox", { name: "Find object" }).fill("db-primary-01");
  await page.getByRole("button", { name: /^db-primary-01 · / }).press("Enter");
  const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
  await diagram.getByRole("button", { name: "Inspect Legacy replication 1" }).click();
  const source = page.getByRole("complementary", { name: "Legacy replication 1" }).getByRole("region", { name: "Sources" });
  const disclosure = source.getByLabel("Addresses and members of db-primary-01");
  await disclosure.press("Enter");
  await expect(source).toContainText("192.0.2.21/32");
  await disclosure.press("Enter");
  await expect(source.getByRole("list", { name: "db-primary-01 member hosts" })).toHaveCount(0);
  await disclosure.press("Enter");
  await expect(page.locator("html")).toHaveAttribute("data-repeat-resolution", "waiting");
  await expect(source).toContainText("Resolving inventory members and addresses…");
  await expect(source).not.toContainText("192.0.2.21/32");
  await page.evaluate(() => document.dispatchEvent(new Event("deny-resolution")));
  await expect(source.getByRole("alert")).toContainText("Could not resolve this endpoint");
  await expect(source.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(source).not.toContainText("192.0.2.21/32");
});
