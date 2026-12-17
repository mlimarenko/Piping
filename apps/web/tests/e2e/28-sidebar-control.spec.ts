import type { Page } from "@playwright/test";
import { apiRequest, captureLayoutThemes, expect, test, waitForConnectionsPageReady } from "./fixtures";
import en from "../../src/shared/i18n/locales/en";

async function mockTerminal(page: Page) {
  const opens: string[] = [];
  const closes: string[] = [];
  const inputs: string[] = [];
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = new Request(input instanceof Request ? input.clone() : new URL(String(input), location.href), init);
      const response = await fetch(input, init);
      if (request.method !== "POST" || new URL(request.url).pathname !== "/api/v1/connections/sessions" || !response.ok) return response;
      const body = await response.json();
      body.proxy.websocket_url = `ws://${location.host}/sidebar-proof/${body.session.id}`;
      return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
    };
  });
  await page.routeWebSocket(/\/sidebar-proof\//, socket => {
    const id = new URL(socket.url()).pathname;
    opens.push(id);
    socket.onClose(() => closes.push(id));
    socket.onMessage(message => { if (message === "a") inputs.push(id); });
    socket.send("\r\nSidebar retained terminal\r\n");
  });
  return { opens, closes, inputs };
}

async function openDemoSsh(page: Page) {
  const host = page.getByRole("button", { name: "web-prod-01", exact: true });
  await host.focus();
  await page.getByTestId("quick-access-00000000-0000-4000-8001-000000000001").press("Enter");
  await page.getByRole("menuitem").filter({ hasText: /SSH/ }).first().press("Enter");
}

test("manual sidebar choice survives retained Connections and route navigation", async ({ page }) => {
  test.setTimeout(90_000);
  const { opens, closes, inputs } = await mockTerminal(page);
  await page.setViewportSize({ width: 960, height: 900 });
  await page.goto("/connections");
  await waitForConnectionsPageReady(page);
  await openDemoSsh(page);
  const workspace = page.getByTestId("session-workspace");
  await expect(workspace).toBeVisible();
  const right = workspace.getByRole("button", { name: /dock.*right|справа/i });
  if (await right.count()) await right.first().click();
  const viewer = workspace.locator(".xterm").first();
  await expect(viewer.locator(".xterm-rows")).toContainText("Sidebar retained terminal");
  const original = await viewer.elementHandle();
  const sidebar = page.locator('[data-slot="app-sidebar"]');
  const toggle = sidebar.getByRole("button", { name: /toggle sidebar/i });
  const searchField = page.getByRole("main").getByRole("textbox", { name: en.connections.searchPlaceholder, exact: true });
  const width = async () => Math.round((await sidebar.boundingBox())!.width);
  // Both presses must change real rendered geometry even with a live right panel.
  await toggle.click();
  await expect.poll(width).toBe(56);
  await toggle.click();
  await expect.poll(width).toBe(256);
  await captureLayoutThemes(page, process.env.PWA156_PROOF_DIR, "connections-960-expanded");
  for (const size of [768, 960, 1440]) {
    await page.setViewportSize({ width: size, height: 900 });
    await expect.poll(width).toBe(256);
    await expect.poll(async () => {
      const panel = (await workspace.boundingBox())!;
      const search = (await searchField.boundingBox())!;
      return size === 768 ? panel.y > search.y + search.height : panel.x > search.x + search.width;
    }).toBe(true);
    const main = (await page.locator("main").boundingBox())!;
    const panel = (await workspace.boundingBox())!;
    const search = (await searchField.boundingBox())!;
    expect(search.width, `search remains usable at ${size}`).toBeGreaterThanOrEqual(140);
    expect(panel.x + panel.width, `panel right edge at ${size}`).toBeLessThanOrEqual(main.x + main.width + 1);
    expect(search.x + search.width, `catalogue right edge at ${size}`).toBeLessThanOrEqual(main.x + main.width + 1);
    if (size === 768) expect(panel.y).toBeGreaterThan(search.y + search.height);
    else {
      expect(panel.width).toBeGreaterThanOrEqual(320);
      expect(panel.x).toBeGreaterThan(search.x + search.width);
    }
    for (const control of [page.getByRole("button", { name: "Filters", exact: true }),
      page.getByRole("button", { name: "Catalogue view and actions", exact: true }),
      workspace.getByRole("button", { name: en.connections.toolsMenu.open, exact: true }).first()]) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(main.x);
      expect(box.x + box.width).toBeLessThanOrEqual(main.x + main.width + 1);
    }
    expect(await viewer.evaluate((element, node) => element === node, original)).toBe(true);
    const preference = await apiRequest(page, "GET", "/api/v1/settings/effective/connections.workspace.panel");
    expect((await preference.json() as { value: { dockPosition: string } }).value.dockPosition).toBe("right");
    console.log("sidebar geometry", JSON.stringify({ viewport: size, main, panel, search }));
    await captureLayoutThemes(page, process.env.PWA156_PROOF_DIR, `connections-${size}`);
    if (size === 768) {
      const views = page.getByRole("group", { name: en.connections.viewSelection });
      for (const mode of ["tree", "cards"] as const) {
        await views.getByRole("button", { name: en.connections.views[mode], exact: true }).click();
        const opener = mode === "tree"
          ? page.getByRole("button", { name: "web-prod-01", exact: true })
          : page.getByTestId(/^host-card-/).first().getByRole("button", { name: /select/i });
        await opener.press("Enter");
        const inspector = page.getByRole("dialog");
        await expect(inspector).toBeFocused();
        await expect(inspector).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        const close = inspector.getByRole("button", { name: "Close", exact: true });
        await expect(close).toBeInViewport({ ratio: 1 });
        await captureLayoutThemes(page, process.env.PWA156_PROOF_DIR, `overlay-${mode}-768`);
        if (mode === "tree") await page.keyboard.press("Escape");
        else await close.click();
        await expect(inspector).toBeHidden();
        await expect(opener).toBeFocused();
        await expect(searchField).toBeInViewport({ ratio: 1 });
        expect(await viewer.evaluate((element, node) => element === node, original)).toBe(true);
        expect(opens).toHaveLength(1);
        expect(closes).toHaveLength(0);
      }
      await views.getByRole("button", { name: en.connections.views.tree, exact: true }).click();
    }
  }
  const navigate = async (section: string, path: string) => {
    const inline = sidebar.locator(`a[href="${path}"]`).filter({ visible: true });
    const menu = page.getByRole("menu", { name: section, exact: true });
    if (!await inline.count()) await sidebar.getByRole("button", { name: section, exact: true }).click();
    await inline.or(menu.locator(`a[href="${path}"]`)).click();
    await expect(menu).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(page.getByTestId("page-not-found")).toHaveCount(0);
  };
  for (const collapsed of [false, true]) {
    if (collapsed) { await toggle.click(); await expect.poll(width).toBe(56); }
    for (const [section, path] of [
      ["Access & Audit", "/audit-logs"], ["Monitoring", "/observability"],
      ["Inventory", "/inventory/resources"], ["Administration", "/administration/settings"],
      ["Connections", "/connections"],
    ]) {
      await navigate(section!, path!);
      await expect.poll(width).toBe(collapsed ? 56 : 256);
      await toggle.click();
      await expect.poll(width).toBe(collapsed ? 256 : 56);
      await toggle.click();
      await expect.poll(width).toBe(collapsed ? 56 : 256);
      if (path === "/audit-logs") {
        await page.setViewportSize({ width: collapsed ? 768 : 960, height: 900 });
        await expect.poll(width).toBe(collapsed ? 56 : 256);
        await captureLayoutThemes(page, process.env.PWA156_PROOF_DIR, collapsed ? "audit-collapsed" : "audit-expanded");
      }
    }
  }
  await toggle.click();
  await expect.poll(width).toBe(256);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Back to connections", exact: true }).click();
  const mobileToggle = page.locator("#mobile-navigation-toggle");
  await mobileToggle.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(mobileToggle).toBeFocused();
  await mobileToggle.click();
  await navigate("Access & Audit", "/audit-logs");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await mobileToggle.click();
  await navigate("Connections", "/connections");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await captureLayoutThemes(page, process.env.PWA156_PROOF_DIR, "connections-mobile");
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(width).toBe(256);
  await page.getByRole("button", { name: /show.*open tab/i }).click();
  await expect(workspace).toBeVisible();
  expect(opens).toHaveLength(1);
  expect(closes).toHaveLength(0);
  expect(await viewer.evaluate((element, node) => element === node, original)).toBe(true);
  await expect(viewer.locator(".xterm-rows")).toContainText("Sidebar retained terminal");
  await viewer.locator(".xterm-helper-textarea").press("a");
  await expect.poll(() => inputs.length).toBe(1);
  expect(inputs).toEqual(opens);
  console.log("sidebar retained socket", JSON.stringify({ opens, closes, inputs }));
});

test("compact navigation keeps direct links and personal settings at both widths", async ({ page }, info) => {
  const { opens, closes } = await mockTerminal(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/connections");
  await waitForConnectionsPageReady(page);
  await openDemoSsh(page);
  const viewer = page.getByTestId("session-workspace").locator(".xterm").first();
  await expect(viewer.locator(".xterm-rows")).toContainText("Sidebar retained terminal");
  const retained = await viewer.elementHandle();

  const sidebar = page.locator('[data-slot="app-sidebar"]');
  const monitor = sidebar.getByRole("link", { name: "Monitoring", exact: true });
  const automation = sidebar.getByRole("button", { name: "Automation", exact: true });
  const inventory = sidebar.getByRole("button", { name: "Inventory", exact: true });
  const connections = sidebar.getByRole("button", { name: "Connections", exact: true });
  await automation.click();
  await sidebar.getByRole("link", { name: "Playbooks", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Playbooks", exact: true })).toBeVisible();
  await expect(automation).toHaveAttribute("aria-expanded", "true");
  await expect(sidebar.locator('a[href="/user/settings"]')).toHaveCount(0);
  await captureLayoutThemes(page, info.outputDir, "desktop-navigation");

  await inventory.press("Enter");
  await expect(inventory).toHaveAttribute("aria-expanded", "true");
  await expect(automation).toHaveAttribute("aria-expanded", "false");
  await monitor.click();
  await expect(page).toHaveURL(/\/observability$/);
  await expect(monitor).toHaveAttribute("aria-current", "page");
  await expect(inventory).toHaveAttribute("aria-expanded", "false");

  await sidebar.getByRole("button", { name: "Toggle sidebar" }).click();
  await expect.poll(async () => Math.round((await sidebar.boundingBox())!.width)).toBe(56);
  await expect(monitor).toBeVisible();
  await connections.press("ArrowDown");
  await page.getByRole("menu", { name: "Connections", exact: true }).getByRole("menuitem", { name: "Workspace", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/connections$/);
  await expect(viewer).toBeVisible();
  expect(await viewer.evaluate((element, original) => element === original, retained)).toBe(true);
  expect(opens).toHaveLength(1);
  expect(closes).toHaveLength(0);

  await automation.press("ArrowDown");
  const popup = page.getByRole("menu", { name: "Automation", exact: true });
  await popup.getByRole("menuitem", { name: "Playbooks" }).press("Enter");
  await expect(popup).toHaveCount(0);
  await expect(page).toHaveURL(/\/playbooks\/catalog$/);
  await expect(page.getByRole("heading", { name: "Playbooks", exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const mobileToggle = page.locator("#mobile-navigation-toggle");
  await mobileToggle.click();
  await expect(monitor).toBeVisible();
  expect((await monitor.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await captureLayoutThemes(page, info.outputDir, "phone-navigation");
  await monitor.click();
  await expect(sidebar).toHaveCount(0);
  await expect(page).toHaveURL(/\/observability$/);
  await expect(mobileToggle).toBeFocused();

  const userMenu = page.getByRole("button", { name: "User menu" });
  await userMenu.press("ArrowDown");
  const personal = page.getByRole("menuitem", { name: "Personal settings" });
  await expect(personal).toBeFocused();
  await captureLayoutThemes(page, info.outputDir, "phone-personal-menu");
  await personal.press("Enter");
  await expect(page).toHaveURL(/\/user\/settings$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/observability$/);
});
