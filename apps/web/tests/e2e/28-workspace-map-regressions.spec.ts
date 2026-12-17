import { apiRequest, captureLayoutThemes, chooseSelectOption, expect, test } from "./fixtures";
import type { Locator, Page } from "@playwright/test";

test.describe("map viewport", () => {
  test.use({ viewport: { width: 320, height: 720 }, hasTouch: true });
  test("fits labels and operates the map and view controls", async ({ appPage: page }) => {
    await page.goto("/connections?lang=en");
    const views = page.getByRole("group", { name: "Workspace view" });
    const mapView = views.getByRole("button", { name: "Map", exact: true });
    await mapView.tap();
    const map = page.locator("svg").filter({ has: page.getByRole("button", { name: "Amsterdam Edge", exact: true }) });
    for (const name of ["Amsterdam Edge", "Frankfurt DC"]) {
      const label = map.getByRole("button", { name, exact: true }).locator("text").filter({ hasText: name });
      await expect(label).toBeVisible();
      const bounds = await label.evaluate(element => {
        const labelRect = element.getBoundingClientRect();
        const mapRect = element.closest("svg")!.getBoundingClientRect();
        return { left: labelRect.left - mapRect.left, right: mapRect.right - labelRect.right, top: labelRect.top - mapRect.top, bottom: mapRect.bottom - labelRect.bottom };
      });
      expect(Math.min(...Object.values(bounds))).toBeGreaterThanOrEqual(0);
    }
    await captureLayoutThemes(page, process.env.MAP_QA_DIR, "map-320");
    const transform = map.locator(":scope > g").first();
    const fitted = await transform.getAttribute("transform");
    await map.hover();
    await page.mouse.wheel(0, -200);
    await expect(transform).not.toHaveAttribute("transform", fitted!);
    await page.getByRole("button", { name: "Fit all locations" }).tap();
    await expect(transform).toHaveAttribute("transform", fitted!);
    await map.getByRole("button", { name: "Amsterdam Edge", exact: true }).tap();
    await expect(page.getByRole("heading", { name: "Amsterdam Edge" })).toBeVisible();
    await page.getByRole("list", { name: "Location targets" }).getByRole("button", { name: /web-prod-01/ }).tap();
    const inspector = targetInspector(page, "web-prod-01");
    await expect(inspector).toBeVisible();
    await inspector.getByRole("button", { name: "Close", exact: true }).tap();
    await page.getByRole("button", { name: "All locations", exact: true }).tap();
    await expect(page.getByRole("button", { name: /Frankfurt DC/ }).last()).toBeVisible();
    for (const name of ["Tree", "Cards", "Table", "Map"]) {
      const view = views.getByRole("button", { name, exact: true });
      const box = await view.boundingBox();
      expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
      await view.tap();
      await expect(view).toHaveAttribute("aria-pressed", "true");
    }
    for (const name of ["Tree", "Cards", "Table", "Map"]) {
      const view = views.getByRole("button", { name, exact: true });
      await view.focus();
      await page.keyboard.press(name === "Cards" ? "Space" : "Enter");
      await expect(view).toHaveAttribute("aria-pressed", "true");
    }
  });

  test("keeps all six catalogue controls on one touch row at 200% text", async ({ appPage: page }) => {
    await page.goto("/connections?lang=en");
    await page.addStyleTag({ content: "html { font-size: 200% !important }" });
    await page.getByRole("group", { name: "Workspace view" }).getByRole("button", { name: "Map", exact: true }).tap();
    const { controls, rows, documentWidth } = await catalogueControls(page);
    expect(documentWidth).toBeLessThanOrEqual(320);
    expect(rows).toHaveLength(1);
    expect(controls.map(control => control.name).sort()).toEqual([
      "Cards",
      "Catalogue view and actions",
      "Filters",
      "Map",
      "Table",
      "Tree",
    ]);
    for (const control of controls) {
      expect(control.width).toBeGreaterThanOrEqual(44);
      expect(control.height).toBeGreaterThanOrEqual(44);
    }
    const map = page.getByRole("region", { name: "Map", exact: true });
    const summary = map.getByRole("button", { name: /Targets: \d+ · Sites:/ });
    await summary.tap();
    const locations = map.getByRole("complementary", { name: "Targets by site" });
    await locations.getByRole("button", { name: /Amsterdam Edge/ }).tap();
    await expect(map.getByRole("button", { name: "All locations", exact: true })).toBeFocused();
    await map.getByRole("button", { name: "Fit all locations" }).tap();
    const marker = map.locator("svg").getByRole("button", { name: "Frankfurt DC", exact: true });
    await marker.scrollIntoViewIfNeeded();
    await expect(marker).toBeInViewport({ ratio: 1 });
  });
});

test.describe("catalogue toolbar with a docked session", () => {
  for (const enlarged of [false, true]) {
    test(`keeps filters and settings out of a lone row in the narrow side catalogue${enlarged ? " at 200% text" : ""}`, async ({ appPage: page }) => {
      // Keep the side dock above its minimum after the sidebar and page gutters scale.
      const width = enlarged ? 1100 : 1024;
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/connections?lang=en");
      if (enlarged) await page.addStyleTag({ content: "html { font-size: 200% !important }" });
      await openMapSession(page);
      await expect(page.getByRole("button", { name: "Close session: web-prod-01" })).toBeVisible();
      const { controls, rows, toolbarWidth, documentWidth } = await catalogueControls(page);
      expect(toolbarWidth).toBeLessThan(600);
      expect(documentWidth).toBeLessThanOrEqual(width);
      expect(rows.length).toBeGreaterThan(1);
      for (const row of rows) expect(row.length).toBeGreaterThan(1);
      expect(controls.map(control => control.name).sort()).toEqual([
        "Cards",
        "Catalogue view and actions",
        "Filters",
        "Map",
        "Table",
        "Tree",
      ]);
      for (const control of controls) {
        expect(control.width).toBeGreaterThanOrEqual(44);
        expect(control.height).toBeGreaterThanOrEqual(44);
      }
      const location = page.getByRole("list", { name: "Location targets" });
      await location.getByRole("button", { name: /web-prod-01/ }).focus();
      const menu = location.getByRole("button", { name: "Other connection options" }).first();
      await menu.focus();
      await expect(menu).toBeInViewport({ ratio: 1 });
      const pair = await menu.evaluate(trigger => {
        const row = trigger.closest("li")!.getBoundingClientRect();
        const action = trigger.previousElementSibling!.getBoundingClientRect();
        const dropdown = trigger.getBoundingClientRect();
        return { inside: action.left >= row.left && dropdown.right <= row.right, aligned: action.top === dropdown.top && action.bottom === dropdown.bottom };
      });
      expect(pair).toEqual({ inside: true, aligned: true });
      await captureLayoutThemes(page, process.env.MAP_QA_DIR, `catalogue-side-${width}${enlarged ? "-text200" : ""}`);
    });
  }
});

test("map overview on desktop", async ({ appPage: page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/connections?lang=en");
  await page.getByRole("button", { name: "Map", exact: true }).click();
  for (const name of ["Amsterdam Edge", "Frankfurt DC"]) {
    await expect(page.locator("svg").getByRole("button", { name, exact: true }).locator("text").filter({ hasText: name })).toBeVisible();
  }
  await captureLayoutThemes(page, process.env.MAP_QA_DIR, "map-1440");
});

function targetInspector(page: Page, name: string) {
  return page.getByRole("complementary", { name, exact: true }).or(page.getByRole("dialog", { name, exact: true }));
}

async function openMapSession(page: Page) {
  await page.getByRole("button", { name: "Map", exact: true }).click();
  await page.getByRole("button", { name: /Targets: \d+ · Sites: \d+/ }).first().click();
  const locations = page.getByRole("complementary", { name: "Targets by site" });
  await locations.getByRole("button", { name: /Amsterdam Edge/ }).click();
  await locations.getByRole("list").getByRole("button", { name: /web-prod-01/ }).click();
  const launched = page.waitForResponse(response => response.url().endsWith("/connections/sessions") && response.request().method() === "POST");
  await page.getByRole("button", { name: "Connect", exact: true }).first().click();
  const ssh = page.getByRole("button", { name: "SSH My SSH", exact: true });
  await Promise.race([
    ssh.waitFor({ state: "visible", timeout: 3000 }).then(() => ssh.click()).catch(() => undefined),
    launched,
  ]);
  expect((await launched).status()).toBe(200);
}

async function catalogueControls(page: Page) {
  return page.evaluate(() => {
    const toolbar = document.querySelector('[data-slot="workspace-toolbar"]');
    if (!(toolbar instanceof HTMLElement)) throw new Error("missing catalogue toolbar");
    const controls = [...toolbar.querySelectorAll("button")].flatMap(element => {
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return [];
      return [{
        name: element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "",
        top: rect.top,
        width: rect.width,
        height: rect.height,
      }];
    });
    const rows: string[][] = [];
    let rowTop: number | null = null;
    for (const control of [...controls].sort((a, b) => a.top - b.top)) {
      if (rowTop === null || Math.abs(control.top - rowTop) > 8) {
        rows.push([]);
        rowTop = control.top;
      }
      rows.at(-1)!.push(control.name);
    }
    return { controls, rows, toolbarWidth: toolbar.getBoundingClientRect().width, documentWidth: document.documentElement.scrollWidth };
  });
}

async function expectInspectorForeground(inspector: Locator) {
  // A Sheet becomes visible before its entry animation reaches the viewport.
  await expect.poll(() => inspector.evaluate(element => {
    const rect = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(rect.left + 48, rect.bottom - 64));
  })).toBe(true);
}

test("distinct Site geography survives target selection and Workspace search", async ({ appPage: page }) => {
  await page.goto("/connections?lang=en&dense-map=1");
  await page.getByRole("button", { name: "Map", exact: true }).click();
  const locations = page.getByRole("complementary", { name: "Targets by site" });
  const frankfurt = page.locator("svg").getByRole("button", { name: "Frankfurt DC", exact: true });
  const amsterdam = page.locator("svg").getByRole("button", { name: /Amsterdam Campus/ });
  await expect(page.locator("svg").getByRole("button", { name: "2 locations", exact: true })).toBeVisible();
  await expect(frankfurt).toHaveCount(0);
  await locations.getByRole("button", { name: /Frankfurt DC/ }).click();
  await expect(frankfurt).toBeVisible();
  await expect(amsterdam).toHaveCount(1);
  const frankfurtPosition = (await frankfurt.getAttribute("transform"))?.match(/translate\(([^ ]+) ([^)]+)\)/);
  const amsterdamPosition = (await amsterdam.getAttribute("transform"))?.match(/translate\(([^ ]+) ([^)]+)\)/);
  expect(frankfurtPosition).toBeTruthy();
  expect(amsterdamPosition).toBeTruthy();
  expect(frankfurtPosition?.[1]).not.toBe(amsterdamPosition?.[1]);
  expect(frankfurtPosition?.[2]).not.toBe(amsterdamPosition?.[2]);
  await locations.getByRole("list").getByRole("button", { name: /fra-web-01/ }).click();
  const inspector = targetInspector(page, "fra-web-01");
  await expect(inspector).toContainText("fra-web-01");
  await inspector.getByRole("button", { name: "Close", exact: true }).click();
  await expect(inspector).toBeHidden();
  await expect(frankfurt).toHaveAttribute("aria-pressed", "true");
  await expect(amsterdam).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("textbox", { name: "Name, address, serial number…", exact: true }).fill("fra-web-01");
  await expect(page.getByRole("button", { name: "Targets: 1 · Sites: 1", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Next page", exact: true })).toHaveCount(0);
  await expect(amsterdam).toHaveCount(0);
  await page.getByRole("button", { name: "Fit all locations", exact: true }).click();
  await expect(frankfurt).toHaveAttribute("aria-pressed", "true");
  await expect(locations.getByRole("heading", { name: "Frankfurt DC", exact: true })).toBeVisible();
  await locations.getByRole("button", { name: "All locations", exact: true }).click();
  const siteSearch = locations.getByRole("textbox", { name: "Find a site…" });
  await siteSearch.fill("Frankfurt");
  await page.getByRole("button", { name: "Clear site search", exact: true }).press("Enter");
  await expect(siteSearch).toBeFocused();
  await expect(siteSearch).toHaveValue("");
  await expect(page.getByRole("textbox", { name: "Name, address, serial number…" })).toHaveValue("fra-web-01");
});

test("retained map refetches Sites after a real Inventory editor mutation", async ({ appPage: page }) => {
  await page.goto("/connections");
  await page.getByRole("button", { name: /^(Map|Карта)$/ }).click();
  await expect(page.getByRole("button", { name: /Unplaced targets \(2\)|Без координат \(2\)/ })).toBeVisible();
  await page.getByRole("button", { name: /^(Inventory|Инвентарь)$/ }).click();
  await page.getByRole("link", { name: /^(Resources|Ресурсы)$/ }).click();
  await page.getByRole("button", { name: /^(Actions|Действия): Remote Lab$/ }).click();
  await page.getByRole("menuitem", { name: /^(Edit|Редактировать)$/ }).click();
  await page.getByRole("spinbutton", { name: /^(Latitude|Широта)$/ }).fill("35.6762");
  await page.getByRole("spinbutton", { name: /^(Longitude|Долгота)$/ }).fill("139.6503");
  const saved = page.waitForResponse(response => response.url().includes("/inventory/sites/00000000-0000-4000-8000-000000005003") && response.request().method() === "PUT");
  await page.getByRole("button", { name: /^(Save Changes|Сохранить изменения)$/ }).click();
  expect((await saved).status()).toBe(200);
  await page.getByRole("button", { name: /^(Connections|Подключения)$/ }).click();
  await page.getByRole("link", { name: /^(Workspace|Рабочее пространство)$/ }).click();
  await expect(page.getByRole("button", { name: /Unplaced targets \(1\)|Без координат \(1\)/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Targets: 10 · Sites: 3|Объектов: 10 · площадок: 3/ })).toBeVisible();
});

test.describe("placed map targets on touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });
  for (const selection of ["marker", "list"]) {
    test(`${selection} selection stays behind the shared inspector`, async ({ appPage: page }) => {
      await page.goto("/connections");
      await page.getByRole("button", { name: /^(Map|Карта)$/ }).tap();
      if (selection === "marker") {
        await page.locator("svg").getByRole("button", { name: /Amsterdam Edge/ }).tap();
      } else {
        await page.getByRole("button", { name: /^(List|Список)$/ }).tap();
        await page.getByRole("button", { name: /Targets: 9 · Sites: 2|Объектов: 9 · площадок: 2/ }).tap();
        await page.getByRole("complementary", { name: /Targets by site|Объекты по площадкам/ }).getByRole("button", { name: /Amsterdam Edge/ }).tap();
      }
      await page.getByRole("list", { name: /Location targets|Объекты площадки/ }).getByRole("button", { name: /web-prod-01/ }).tap();
      const inspector = targetInspector(page, "web-prod-01");
      await expect(inspector).toBeVisible();
      await expectInspectorForeground(inspector);
      await inspector.getByRole("button", { name: /^(Placement and role|Размещение и роль)$/ }).tap();
      await inspector.getByRole("button", { name: /^(Close|Закрыть)$/ }).tap();
      await expect(inspector).toBeHidden();
    });
  }
});

for (const mobile of [false, true]) {
  test.describe(`dense location ${mobile ? "touch" : "desktop"}`, () => {
    test.use({ viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 }, hasTouch: mobile });
    test("keeps every cluster member and Close reachable at 44 px", async ({ appPage: page }) => {
      await page.goto("/connections?lang=en");
      const map = page.getByRole("button", { name: "Map", exact: true });
      await expect(map).toBeVisible();
      // Distinct coordinates prevent Site deduplication but remain within one marker at maximum zoom.
      const seeded = await apiRequest(page, "PUT", "/api/v1/inventory/sites/00000000-0000-4000-8000-000000005003", {
        data: { name: "Remote Lab", slug: "remote-lab", latitude: "52.367601", longitude: "4.9041" },
      });
      expect(seeded.status()).toBe(200);
      await map.click();
      const cluster = page.locator("svg").getByRole("button", { name: "2 locations", exact: true });
      await cluster.press("Enter");
      const members = page.getByRole("region", { name: "Locations in this group" });
      const close = members.getByRole("button", { name: "Close", exact: true });
      const first = members.getByRole("button", { name: "Amsterdam Edge", exact: true });
      await expect(first).toBeFocused();
      for (const target of [first, members.getByRole("button", { name: "Remote Lab", exact: true }), close]) {
        await expect(target).toBeVisible();
        const box = await target.boundingBox();
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
      await captureLayoutThemes(page, process.env.MAP_QA_DIR, `cluster-members-${mobile ? 390 : 1440}`);
      await close.press("Enter");
      await expect(members).toBeHidden();
      await expect(cluster).toBeFocused();
    });
    test("browses 500 targets with bounded rows and the real inspector", async ({ appPage: page }) => {
      if (mobile) await page.setViewportSize({ width: 320, height: 844 });
      await page.goto("/connections?lang=en&dense-map=1");
      const activate = async (locator: ReturnType<typeof page.getByRole>) => mobile ? locator.tap() : locator.click();
      await activate(page.getByRole("button", { name: "Map", exact: true }));
      const locations = page.getByRole("complementary", { name: "Targets by site" });
      const inspector = targetInspector(page, "ams-vm-499");
      const webInspector = targetInspector(page, "web-prod-01");
      const summary = page.getByRole("button", { name: "Targets: 506 · Sites: 4" });
      await expect(summary).toBeVisible();
      if (mobile) await activate(page.getByRole("button", { name: "List", exact: true }));
      if (process.env.MAP_QA_DIR) await page.screenshot({ path: `${process.env.MAP_QA_DIR}/${mobile ? "mobile" : "desktop"}-overview.png`, animations: "disabled" });
      await activate(locations.getByRole("button", { name: /Amsterdam Campus/ }));
      await expect(inspector).toHaveCount(0);
      await expect(locations.getByText("Targets: 501 · Sites: 2")).toBeVisible();
      const site = locations.getByRole("combobox", { name: "Site in this location" });
      await expect(site).toHaveText("All 2 sites");
      if (mobile) expect((await site.boundingBox())?.height).toBeGreaterThanOrEqual(44);
      await site.press("ArrowDown");
      await expect(page.getByRole("option", { name: "All 2 sites", exact: true })).toBeFocused();
      await captureLayoutThemes(page, process.env.MAP_QA_DIR, `${mobile ? "mobile" : "desktop"}-site-options`);
      await page.keyboard.press("Escape");
      await expect(site).toBeFocused();
      await chooseSelectOption(site, "Amsterdam Edge (500)", mobile ? "tap" : "keyboard");
      await expect(locations.getByText("500 of 501 targets")).toBeVisible();
      await expect(page.getByRole("button", { name: "Devices 250", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "VMs 250", exact: true })).toBeVisible();
      const rows = page.getByRole("list", { name: "Location targets" }).locator("li > button:first-child");
      await expect(rows).toHaveCount(25);
      const firstPage = await rows.allTextContents();
      const firstRow = await rows.first().innerText();
      if (process.env.MAP_QA_DIR) await page.screenshot({ path: `${process.env.MAP_QA_DIR}/${mobile ? "mobile" : "desktop"}-dense-list.png`, animations: "disabled" });
      await activate(page.getByRole("button", { name: "Next page", exact: true }));
      await expect(rows.first()).not.toHaveText(firstRow);
      const secondPage = await rows.allTextContents();
      expect(secondPage).toHaveLength(25);
      expect(secondPage.every(label => !firstPage.includes(label))).toBe(true);
      await activate(page.getByRole("button", { name: "VMs 250", exact: true }));
      await expect(locations.getByText("250 of 501 targets")).toBeVisible();
      const search = locations.getByRole("textbox", { name: "Search targets in this location" });
      await search.fill("AMS-VM-499");
      await expect(locations.getByText("1 of 501 targets")).toBeVisible();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText("ams-vm-499");
      if (mobile) await activate(rows.first());
      else { await rows.first().focus(); await rows.first().press("Enter"); }
      await expect(inspector).toContainText("ams-vm-499");
      await activate(inspector.getByRole("button", { name: "Placement and role", exact: true }));
      if (mobile) await expectInspectorForeground(inspector);
      await activate(inspector.getByRole("button", { name: "Close", exact: true }));
      await expect(search).toHaveValue("AMS-VM-499");
      await search.fill("no-such-target");
      await expect(locations.getByText("No matching results")).toBeVisible();
      await activate(locations.getByRole("button", { name: "Clear search and filters", exact: true }).first());
      await expect(site).toHaveText("All 2 sites");
      await expect(locations.getByRole("button", { name: "All 501" })).toBeVisible();
      await expect(rows).toHaveCount(25);
      await search.fill("web-prod-01");
      await activate(rows.first());
      await activate(webInspector.getByRole("button", { name: "Connect", exact: true }));
      const sessionAction = webInspector.getByRole("button", { name: "SSH My SSH", exact: true });
      await expect(sessionAction).toBeVisible();
      if (process.env.MAP_QA_DIR) await page.screenshot({ path: `${process.env.MAP_QA_DIR}/${mobile ? "mobile" : "desktop"}-inspector.png`, animations: "disabled" });
      await activate(webInspector.getByRole("button", { name: "Close", exact: true }));
      await search.focus();
      await search.press("Escape");
      await expect(summary).toBeFocused();
      await expect(search).toHaveCount(0);
      const unplaced = page.getByRole("button", { name: "Unplaced targets (2)" });
      await activate(unplaced);
      await expect(page.getByText("No site assigned", { exact: true })).toBeVisible();
      await expect(page.getByText("Site coordinates missing or invalid", { exact: true })).toBeVisible();
      await expect(locations.getByRole("button", { name: "All locations", exact: true })).toBeFocused();
      await locations.getByRole("textbox", { name: "Search unplaced targets" }).press("Escape");
      await expect(unplaced).toBeFocused();
      await expect(page.getByText("No site assigned", { exact: true })).toBeHidden();
      await activate(locations.getByRole("button", { name: /Amsterdam Campus/ }));
      await search.fill("web-prod-01");
      await activate(rows.first());
      const launched = page.waitForResponse(response => response.url().endsWith("/connections/sessions") && response.request().method() === "POST");
      await activate(sessionAction);
      const response = await launched;
      expect(response.status()).toBe(200);
      expect((await response.json()).session).toMatchObject({ target_id: "00000000-0000-4000-8001-000000000001", protocol: "ssh" });
    });
  });
}
