import { captureLayoutThemes, expect, expectEditorActionSize, expectRoutedPage, test } from "./fixtures";

const routes = [
  "/access-control",
  "/access-control?tab=directory&section=users",
  "/access-control?tab=directory&section=groups",
  "/access-control?tab=directory&section=roles",
  "/access-control?tab=directory&section=grants",
  "/access-control?tab=sso",
  "/audit-logs",
  "/mcp",
  "/administration/license",
  "/administration/webhooks",
  "/administration/branding",
  "/administration/settings",
  "/administration/site-runners",
  "/administration/backup",
  "/user/settings",
  "/user/settings/credentials/new",
  "/user/settings/tokens/new",
  "/api-docs",
] as const;

test("resource search keeps the token draft scoped and returns keyboard focus", async ({ appPage: page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/user/settings/tokens/new?lang=ru");
  const resources = page.getByRole("button", { name: "Выбор ресурсов" });
  await expect(resources).toBeVisible();
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  await resources.press("Enter");
  await page.getByRole("checkbox", { name: "Подключение connect" }).press("Space");
  const picker = page.getByRole("combobox", { name: /connect:connection_target/ });
  await picker.press("Enter");
  const search = page.getByRole("combobox", { name: /Поиск объектов/ });
  await expect(search).toBeFocused();
  await search.fill("web-prod");
  await expect(page.getByRole("option", { name: "web-prod-01" })).toHaveAttribute("aria-selected", "true");
  await search.press("Enter");
  await search.press("Escape");
  await expect(picker).toBeFocused();
  await expect(picker).toHaveText("Выбрано: 1");
  await expect(page.getByRole("button", { name: /Убрать web-prod-01/ })).toBeVisible();
  for (const control of [resources, picker]) {
    expect(await control.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
  }
});

const unavailableRoutes = [
  "/connections/config/00000000-0000-0000-0000-000000000000",
  "/connections/config/00000000-0000-0000-0000-000000000000/edit",
  "/connections/proxies/00000000-0000-0000-0000-000000000000",
  "/connections/proxies/00000000-0000-0000-0000-000000000000/edit",
  "/user/settings/credentials/00000000-0000-0000-0000-000000000000/edit",
  ...["sources", "metrics", "sets", "alert-sources"].flatMap(family => [
    `/observability/${family}/00000000-0000-0000-0000-000000000000`,
    `/observability/${family}/00000000-0000-0000-0000-000000000000/edit`,
  ]),
] as const;

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 320, height: 844 },
]) {
  test(`sign-in and recovery keep named controls and focus at ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.goto("/auth/redirect?error=license_seat_limit&lang=en");
    const recovery = page.getByRole("link", { name: "Back to Login" });
    await expect(recovery).toHaveAttribute("href", "/auth/login?error=license_seat_limit");
    await recovery.press("Enter");
    const identifier = page.getByLabel("Identifier");
    const password = page.getByLabel("Password", { exact: true });
    const submit = page.getByRole("button", { name: "Sign in", exact: true });
    await expect(page.getByRole("alert")).toBeVisible();
    await submit.press("Enter");
    await expect(identifier).toBeFocused();
    await expect(identifier).toHaveAccessibleDescription("Identifier is required");
    await identifier.fill("fixture-account");
    await identifier.press("Enter");
    await expect(password).toBeFocused();
    await expect(password).toHaveAccessibleDescription("Password is required");
    await page.getByRole("button", { name: "Show password" }).press("Enter");
    await expect(password).toHaveAttribute("type", "text");
    await page.getByRole("button", { name: "Hide password" }).press("Enter");
    await expect(password).toHaveAttribute("type", "password");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await captureLayoutThemes(page, process.env.PWA106_PROOF_DIR, `sign-in-${viewport.name}`);
  });

  test.describe(`access, administration and account at ${viewport.name}`, () => {
    for (const route of routes) {
      test(`${route} keeps readable content and reachable actions`, async ({ appPage: page }) => {
        await page.setViewportSize(viewport);
        await page.goto(route);
        await expectRoutedPage(page);
        const main = page.locator("#main-content");
        if (route.endsWith("/new")) await expect(main.getByRole("textbox").first()).toBeVisible();
        await expect(page.locator('[data-slot="app-header"]').getByRole("heading", { level: 1 })).toHaveCount(1);
        await expect(main.getByRole("heading", { level: 1 })).toHaveCount(0);
        const geometry = await page.evaluate(() => ({
          width: document.documentElement.clientWidth,
          scrollWidth: document.documentElement.scrollWidth,
        }));
        expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
        await captureLayoutThemes(page, process.env.PWA106_PROOF_DIR,
          `${route.slice(1).replaceAll(/[/?=&]/g, "-")}-${viewport.name}`);
        if (route.endsWith("/new")) {
          const cancel = main.getByRole("button", { name: /^(cancel|отмена)$/i });
          await cancel.scrollIntoViewIfNeeded();
          await expect(cancel).toBeInViewport({ ratio: 1 });
          await expectEditorActionSize(cancel);
          await cancel.click();
          await expect(page).not.toHaveURL(new RegExp(`${route}$`));
        }
      });
    }
    for (const route of unavailableRoutes) {
      test(`${route} keeps heading and navigation for a missing record`, async ({ appPage: page }) => {
        await page.setViewportSize(viewport);
        await page.goto(route);
        await expectRoutedPage(page);
        const main = page.locator("#main-content");
        await expect(main.getByText(/not found|не найден|не найдена|не найдены|failed to load|не удалось загрузить/i).first()).toBeVisible();
        await expect(page.locator('[data-slot="app-header"]').getByRole("heading", { level: 1 })).toHaveCount(1);
        await expect(main.getByRole("heading", { level: 1 })).toHaveCount(0);
        const back = page.getByRole("link", { name: /back|назад/i })
          .or(page.getByRole("button", { name: /back|назад|cancel|отмена/i })).first();
        await back.scrollIntoViewIfNeeded();
        await expect(back).toBeInViewport({ ratio: 1 });
        await back.click();
        await expect(page).not.toHaveURL(new RegExp(`${route}$`));
      });
    }
    test("inventory navigation changes resource with the keyboard", async ({ appPage: page }) => {
      await page.setViewportSize(viewport);
      await page.goto("/inventory/resources?entity=Sites");
      await expectRoutedPage(page);
      const navigation = page.getByRole("navigation", { name: "DCIM", exact: true });
      const sites = navigation.getByRole("link", { name: /^(sites|площадк)/i });
      const locations = navigation.getByRole("link", { name: /^(locations|локаци)/i });
      await expect(sites).toHaveAttribute("aria-current", "page");
      await sites.press("Tab");
      await expect(locations).toBeFocused();
      await expect(locations).toBeInViewport({ ratio: 1 });
      await locations.press("Enter");
      await expect(page).toHaveURL(/entity=Locations/);
      await expect(locations).toHaveAttribute("aria-current", "page");
      await expect(sites).not.toHaveAttribute("aria-current", "page");
      await expect(page.locator('[data-slot="app-header"]').getByRole("heading", { level: 1 })).toHaveText(/locations|локаци/i);
      await captureLayoutThemes(page, process.env.PWA106_PROOF_DIR, `inventory-search-picker-${viewport.name}`);
    });
    for (const editor of [
      { section: "users", route: "/access-control?tab=directory&section=users", action: /add user|добавить пользователя/i },
      { section: "groups", route: "/access-control?tab=directory&section=groups", action: /add group|добавить группу/i },
      { section: "roles", route: "/access-control?tab=directory&section=roles", action: /add role|добавить роль/i },
      { section: "policies", route: "/access-control", action: /new rule|новое правило/i },
      { section: "webhooks", route: "/administration/webhooks", action: /add webhook|добавить вебхук/i },
      { section: "secrets", route: "/automation/secrets", action: /new secret|новый секрет/i },
      { section: "custom fields", route: "/inventory/custom-fields", action: /new field|новое поле/i },
    ]) {
      test(`${editor.section} authoring keeps a reachable footer and restores focus`, async ({ appPage: page }) => {
        await page.setViewportSize({ width: viewport.name === "mobile" ? 320 : viewport.width, height: viewport.height });
        await page.goto(editor.route);
        await expectRoutedPage(page);
        const open = page.getByRole("button", { name: editor.action }).first();
        await open.click();
        const host = page.locator("[data-entity-editor-host]");
        const editorHeader = host.locator('[data-slot="entity-editor-page"] > header');
        await expect(editorHeader).toHaveCount(1);
        await expect(editorHeader.getByRole("heading", { level: 2 })).toHaveCount(1);
        await expect(editorHeader.getByRole("heading", { level: 2 })).toBeVisible();
        await expect(page.locator('[data-slot="page-actions-host"]')).toBeHidden();
        await expect(host.getByRole("textbox").first()).toBeVisible();
        await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
        await expect(page.locator('[data-slot="app-header"]').getByRole("heading", { level: 1 })).toHaveCount(1);
        const cancel = host.locator("footer").getByRole("button", { name: /^(cancel|отмена)$/i });
        await cancel.scrollIntoViewIfNeeded();
        await expect(cancel).toBeInViewport({ ratio: 1 });
        await expect(cancel).toBeEnabled();
        await captureLayoutThemes(page, process.env.PWA106_PROOF_DIR, `access-${editor.section}-editor-${viewport.name}`);
        await cancel.press("Enter");
        await expect(host).toHaveCount(0);
        await expect(open).toBeFocused();
      });
    }
  });
}
