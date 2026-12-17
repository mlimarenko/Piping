import { captureLayoutThemes, expect, expectRoutedPage, test } from "./fixtures";
import en from "../../src/shared/i18n/locales/en";
import ru from "../../src/shared/i18n/locales/ru";

test("Enter and the footer validate the same address group without submitting a picker search", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/inventory/dataflows/address-groups/new?lang=en");
  const member = page.getByRole("combobox", { name: "Object 1", exact: true });
  await expect(member).toBeEnabled();
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  const name = page.locator("#address-group-name");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(name).toBeFocused();
  await name.fill("Edge");
  await expect(name).toBeFocused();
  await name.press("Enter");
  await expect(member).toBeFocused();
  await expect(member).toHaveAccessibleDescription(en.dataflows.endpointError);
  await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
  await member.press("Enter");
  const search = page.locator("[data-picker-panel] input");
  await search.fill("no-such-object");
  await expect(page.getByRole("option")).toHaveCount(0);
  await search.press("Enter");
  await expect(search).toBeFocused();
  await search.press("Escape");
  await expect(member).toBeFocused();
  await expect(name).toHaveValue("Edge");
});

for (const [lang, strings] of Object.entries({ en, ru })) {
  test(`column choices keep their labels and keyboard focus at 200% in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(`/inventory/dataflows/groups?lang=${lang}`);
    const column = strings.dataflows.groupApplication;
    await expect(page.getByRole("columnheader", { name: column, exact: true })).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    const trigger = page.getByRole("button", { name: strings.dataTable.columnsButton, exact: true });
    await trigger.press("Enter");
    const picker = page.getByRole("dialog", { name: strings.dataTable.columnsTitle });
    const search = picker.getByRole("textbox", { name: strings.dataTable.searchColumns });
    await expect(search).toBeFocused();
    await expect(search).toBeInViewport({ ratio: 1 });
    const reset = picker.getByRole("button", { name: strings.dataTable.columnsReset });
    await expect(reset).toBeDisabled();
    expect(await picker.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    for (const label of await picker.locator('[data-slot="column-label"]').all()) {
      expect(await label.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    }
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `columns-zoom-${lang}`);
    await search.press("Tab");
    const choice = picker.getByRole("checkbox", { name: column, exact: true });
    await expect(choice).toBeFocused();
    await expect(choice).toBeInViewport({ ratio: 1 });
    await choice.press("Space");
    await expect(choice).not.toBeChecked();
    await expect(page.getByRole("columnheader", { name: column, exact: true })).toHaveCount(0);
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `columns-hidden-${lang}`);
    await reset.press("Enter");
    await expect(choice).toBeChecked();
    await expect(search).toBeFocused();
    await search.press("Escape");
    await expect(trigger).toBeFocused();
    await expect(page.getByRole("columnheader", { name: column, exact: true })).toBeVisible();
  });

  test(`search keeps its scope and focus as the hint resizes in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto(`/playbooks/catalog?source=own&lang=${lang}`);
    const toolbar = page.locator('[data-slot="search-input"]');
    const name = strings.playbooks.catalog.searchOwn;
    const field = toolbar.getByRole("textbox", { name, exact: true });
    await expect(field).toHaveAttribute("placeholder", name);
    await field.pressSequentially("Synthetic");
    await expect(field).toHaveValue("Synthetic");
    await expect(page).toHaveURL(url => url.searchParams.get("search") === "Synthetic" && url.searchParams.get("source") === "own");
    await toolbar.getByRole("button", { name: strings.playbooks.catalog.clearSearch }).press("Enter");
    await expect(field).toHaveValue("");
    await expect(field).toBeFocused();
    const zoom = await page.addStyleTag({ content: "html { font-size: 200% !important } [data-slot=search-input] { max-width: 180px }" });
    await expect(field).toHaveAttribute("placeholder", strings.search);
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `search-zoom-${lang}`);
    await zoom.evaluate(node => { node.parentNode?.removeChild(node); });
    await expect(field).toHaveAttribute("placeholder", name);
    await expect(field).toBeFocused();
  });

  test(`tall page actions do not hide the workspace at 200% text in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.goto(`/automation/secrets?lang=${lang}`);
    const field = page.locator('[data-slot="search-input"] input');
    await expect(field).toBeVisible();
    await page.addStyleTag({ content: "html { font-size: 200% !important }" });
    await page.evaluate(() => document.fonts.ready.then(() => null));
    const navigation = page.locator("#mobile-navigation-toggle");
    const footer = page.getByRole("contentinfo");
    await expect(navigation).toBeInViewport();
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `shell-header-zoom-${lang}`);
    await field.click();
    await expect(field).toBeFocused();
    await expect(field).toBeInViewport({ ratio: 1 });
    await field.fill("missing");
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `shell-content-zoom-${lang}`);
    await footer.getByRole("link").last().focus();
    await expect(footer).toBeInViewport();
    await navigation.focus();
    await expect(navigation).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  });

  test(`saved filter controls fit beside the search results at 200% text in ${lang}`, async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await page.goto(`/inventory/dataflows?view=list&lang=${lang}`);
    const save = page.getByRole("button", { name: strings.inventory.savedFilters.saveCurrent, exact: true });
    await expect(save).toBeVisible();
    await page.addStyleTag({ content: "html { font-size: 200% !important }" });
    await save.focus();
    await expect(save).toBeInViewport({ ratio: 1 });
    await expect(save).toBeFocused();
    expect(await page.getByRole("main").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `save-filter-${lang}`);
    await save.press("Enter");
    const name = page.getByRole("textbox", { name: strings.inventory.savedFilters.nameLabel });
    await expect(name).toBeFocused();
    await name.press("Escape");
    await expect(save).toBeFocused();
  });
}

test("quick edits, clear and Back keep the list query separate from global search", async ({ page }) => {
  await page.goto("/inventory/dataflows?view=list&lang=en#flows");
  const search = page.locator('main [data-slot="search-input"]');
  const field = search.getByRole("textbox");
  await field.pressSequentially("quickfilter");
  await field.press("Home");
  await field.press("Delete");
  await field.press("Q");
  await expect(field).toHaveValue("Quickfilter");
  await expect(page).toHaveURL(url => url.searchParams.get("q") === "Quickfilter" && url.hash === "#flows");
  await page.getByRole("button", { name: "Search portal" }).click();
  const global = page.getByRole("dialog").locator("[cmdk-input]");
  await global.pressSequentially("configuration");
  await expect(global).toHaveValue("configuration");
  await expect(page).toHaveURL(url => url.searchParams.get("globalSearch") === "configuration" && url.searchParams.get("q") === "Quickfilter");
  await global.press("Escape");
  await expect(global).toBeHidden();
  await page.getByRole("link", { name: "Applications", exact: true }).click();
  await expect(page).toHaveURL(/\/inventory\/dataflows\/applications/);
  await page.goBack();
  await expect(field).toHaveValue("Quickfilter");
  await field.press("Tab");
  const clear = search.getByRole("button", { name: "Clear" });
  await expect(clear).toBeFocused();
  await clear.press("Space");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("");
  await expect(page).toHaveURL(url => url.searchParams.get("view") === "list" && !url.searchParams.has("q"));
});

for (const width of [1440, 320]) {
  test(`shared menu has one keyboard focus edge at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    await page.goto("/administration/settings?lang=en");
    await expect(page.getByRole("heading", { name: en.navItems.instanceSettings, exact: true })).toBeVisible();
    const trigger = page.getByRole("button", { name: en.topBar.userMenu, exact: true });
    await trigger.press("ArrowDown");
    const menu = page.getByRole("menu");
    const settings = menu.getByRole("menuitem", { name: en.navItems.settings, exact: true });
    const language = menu.getByRole("menuitem", { name: /^Language:/ });
    await expect(settings).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(language).toBeFocused();

    for (const theme of ["light", "dark"] as const) {
      await page.evaluate(mode => {
        document.documentElement.classList.remove("light", "dark");
        document.documentElement.classList.add(mode);
      }, theme);
      const style = await language.evaluate(el => {
        const s = getComputedStyle(el);
        const menu = el.closest('[role="menu"]')!.getBoundingClientRect();
        return { outline: s.outlineStyle, width: s.outlineWidth, offset: s.outlineOffset, shadow: s.boxShadow,
          visible: el.matches(":focus-visible"), bounded: menu.left >= 0 && menu.right <= innerWidth && menu.top >= 0 && menu.bottom <= innerHeight };
      });
      expect(style).toEqual({ outline: "solid", width: "1px", offset: "-1px", shadow: "none", visible: true, bounded: true });
    }
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `user-menu-after-${width}`);
    await settings.hover();
    await expect(settings).toHaveAttribute("data-highlighted", "");
    await expect.poll(() => settings.evaluate(el => getComputedStyle(el).outlineStyle)).toBe("none");
    await page.keyboard.press("ArrowDown");
    await expect(language).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.press("ArrowDown");
    await settings.press("Enter");
    await expect(page).toHaveURL(/\/user\/settings(?:\?|$)/);
    await expectRoutedPage(page);
  });

  test(`connection tree uses the same focus edge without outlining the row at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    await page.goto("/connections?lang=en");
    if (width === 320) await page.getByRole("button", { name: en.connections.views.tree, exact: true }).click();
    const host = page.getByRole("button", { name: "web-prod-01", exact: true });
    await expect(host).toBeVisible();
    await page.keyboard.press("Tab");
    await host.focus();
    await expect(host).toHaveCSS("outline-style", "solid");
    await expect(host).toHaveCSS("outline-width", "1px");
    expect(await host.evaluate(element => getComputedStyle(element, "::after").boxShadow)).toBe("none");
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `tree-focus-after-${width}`);
    const menuTrigger = page.getByRole("button", { name: en.connections.connectAs.alternatives, exact: true });
    await expect(menuTrigger).toBeVisible();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: en.connections.connectAs.launchMenu, exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menuTrigger).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByRole("button", { name: en.connections.connectAs.launchMenu, exact: true })).toBeFocused();
    await menuTrigger.press("Enter");
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem").filter({ hasText: /SSH/ }).first()).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(menuTrigger).toBeFocused();
  });

  test(`a focused topology node keeps its label visible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    await page.goto("/inventory/dataflows?lang=en&view=topology");
    const topology = page.getByRole("region", { name: en.dataflows.topologyTitle, exact: true });
    const search = topology.getByRole("textbox", { name: en.dataflows.explorerFindObject, exact: true });
    await search.fill("00000000-0000-4000-8001-000000000002");
    await topology.getByRole("button", { name: "db-primary-01 · Device", exact: true }).press("Enter");
    const node = topology.getByRole("button", { name: "Highlight connections for db-primary-01", exact: true });
    await expect(node).toHaveAttribute("aria-pressed", "true");
    await expect(node).toBeFocused();
    await expect(node).toHaveCSS("outline-width", "1px");
    await expect(node).toHaveCSS("outline-style", "solid");
    await expect(node).toContainText("db-primary-01");
    await expect(page.getByRole("tooltip")).toHaveCount(0);
    await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `topology-node-focus-${width}`);
    await topology.getByRole("button", { name: "Inspect Application database 1", exact: true }).press("Enter");
    const detailTitle = page.getByRole("heading", { name: "Application database 1", exact: true })
      .and(page.locator('[tabindex="-1"]'));
    await expect(detailTitle).toBeVisible();
    await expect(page).toHaveURL(/[?&]flow=demo-dataflow-1(?:&|$)/);
  });

  test(`dataflow feedback stays compact and restores focus at ${width}px`, async ({ page }) => {
    type FeedbackWindow = Window & { flowFixture?: { first?: () => void; recover?: () => void; mode: "error" | "recover"; reads: number } };
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      const fixture: NonNullable<FeedbackWindow["flowFixture"]> = { mode: "error", reads: 0 };
      (window as FeedbackWindow).flowFixture = fixture;
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href);
        if (url.origin !== location.origin) return original(input, init);
        if (url.pathname === "/api/v1/auth/me" && location.pathname === "/audit-logs") {
          const response = await original(input, init);
          if (response.ok) return Response.json({ ...await response.json(), roles: [], capabilities: [], ui_capabilities: [] });
          return response;
        }
        if (url.pathname !== "/api/v1/inventory/dataflows") return original(input, init);
        fixture.reads++;
        if (fixture.reads === 1) await new Promise<void>(resolve => { fixture.first = resolve; });
        if (fixture.mode === "error") return Response.json({ code: "UNAVAILABLE", message: "Synthetic gateway failure" }, { status: 503 });
        await new Promise<void>(resolve => { fixture.recover = resolve; });
        return Response.json({ items: [], total: 0, limit: 100, offset: 0 });
      };
    });
    const proof = process.env.PIPING_UI_PROOF_DIR;
    await page.goto("/inventory/dataflows?lang=en");
    const main = page.getByRole("main");
    await expect(main.getByRole("status").filter({ hasText: en.dataflows.overviewLoading })).toBeVisible();
    await expect.poll(() => page.evaluate(() => Boolean((window as FeedbackWindow).flowFixture?.first))).toBe(true);
    await captureLayoutThemes(page, proof, `dataflows-loading-${width}`);
    await page.evaluate(() => (window as FeedbackWindow).flowFixture?.first?.());
    const alert = main.getByRole("alert").filter({ hasText: en.dataflows.loadFailed });
    await expect(alert).toBeVisible({ timeout: 10000 });
    const retry = main.getByRole("button", { name: en.retry, exact: true });
    await retry.focus();
    await captureLayoutThemes(page, proof, `feedback-error-after-${width}`);
    const reads = await page.evaluate(() => {
      const fixture = (window as FeedbackWindow).flowFixture;
      if (!fixture) throw new Error("Missing dataflow fixture");
      fixture.mode = "recover";
      return fixture.reads;
    });
    await page.keyboard.press("Enter");
    const pending = main.getByRole("button", { name: en.loading, exact: true });
    await expect(pending).toBeFocused();
    await expect(pending).toHaveAttribute("aria-disabled", "true");
    await expect(pending).toHaveAttribute("aria-busy", "true");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as FeedbackWindow).flowFixture?.reads)).toBe(reads + 1);
    await captureLayoutThemes(page, proof, `dataflows-retry-pending-${width}`);
    await page.evaluate(() => (window as FeedbackWindow).flowFixture?.recover?.());
    await expect(alert).toHaveCount(0);
    await expect(main.getByText(en.dataflows.empty, { exact: true })).toBeVisible();
    await expect(main.getByRole("textbox", { name: en.dataflows.search })).toBeFocused();
    await captureLayoutThemes(page, proof, `dataflows-recovered-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.goto("/audit-logs?lang=en");
    const denial = main.getByRole("alert");
    await expect(denial).toHaveText(en.accessDenied.body);
    await expect(page.getByRole("heading", { name: en.accessDenied.title, exact: true })).toHaveCount(1);
    await expect(main.getByRole("button", { name: en.retry, exact: true })).toHaveCount(0);
    await captureLayoutThemes(page, proof, `feedback-denied-after-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const scenario of [
  { language: "en", width: 1440, height: 900 },
  { language: "ru", width: 390, height: 844 },
] as const) {
  test(`inventory target repair ${scenario.language} ${scenario.width}`, async ({ page }, info) => {
    const strings = scenario.language === "en" ? en : ru;
    await page.setViewportSize(scenario);
    await page.addInitScript(language => {
      Object.defineProperty(navigator, "language", { value: language });
      Object.defineProperty(navigator, "languages", { value: [language] });
      const original = window.fetch.bind(window);
      Object.assign(window, { inventoryFixtureMode: "empty", inventoryFixtureQueries: [] });
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const fixture = window as unknown as { inventoryFixtureMode: string; inventoryFixtureQueries: Record<string, string>[] };
        if (url.origin !== location.origin) return original(input, init);
        if (url.pathname === "/api/v1/auth/me") {
          const response = await original(input, init);
          return new Response(JSON.stringify({ ...await response.json(), roles: [], capabilities: [{ action: "READ", resource_type: "INVENTORY" }] }), { headers: { "Content-Type": "application/json" } });
        }
        if (url.pathname === "/api/v1/inventory/devices") {
          fixture.inventoryFixtureQueries.push(Object.fromEntries(url.searchParams));
          if (url.searchParams.get("limit") === "100" && fixture.inventoryFixtureMode === "hold") {
            fixture.inventoryFixtureMode = "rows";
            await new Promise<void>(resolve => window.addEventListener("release-page", () => resolve(), { once: true }));
          }
          const empty = fixture.inventoryFixtureMode === "empty" || Boolean(url.searchParams.get("status")) || Boolean(url.searchParams.get("search"));
          return new Response(JSON.stringify({ items: empty ? [] : [{ id: "fixture-device", name: "Fixture device", status: "active" }], total: fixture.inventoryFixtureMode === "empty" ? 0 : 120, limit: Number(url.searchParams.get("limit") ?? 50), offset: Number(url.searchParams.get("offset") ?? 0) }), { headers: { "Content-Type": "application/json" } });
        }
        return original(input, init);
      };
    }, scenario.language);
    const latestQuery = () => page.evaluate(() => {
      const queries = (window as unknown as { inventoryFixtureQueries: Record<string, string>[] }).inventoryFixtureQueries;
      return queries.at(-1);
    });
    await page.goto("/inventory/resources?entity=Devices");
    await expectRoutedPage(page);
    await expect(page.getByText(strings.inventory.resources.noAvailableRecords, { exact: true })).toBeVisible();
    await expect(page.getByText(strings.inventory.resources.createEntry.replace("{{entity}}", strings.inventory.resources.entities.Devices.one), { exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: strings.create, exact: true })).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("readonly-empty.png"), fullPage: true });
    await page.evaluate(() => { (window as unknown as { inventoryFixtureMode: string }).inventoryFixtureMode = "rows"; });
    await page.getByRole("button", { name: strings.refresh, exact: true }).click();
    await expect(page.getByText("Fixture device", { exact: true }).first()).toBeVisible();
    const search = page.getByPlaceholder(strings.inventory.resources.searchPlaceholder.replace("{{entity}}", strings.inventory.resources.entities.Devices.other));
    const pageSize = page.getByRole("combobox", { name: strings.pagination.perPageLabel });
    const viewport = page.locator('[data-table-id="inventory.Devices"] [data-table-scroll-viewport]');
    await page.evaluate(() => { (window as unknown as { inventoryFixtureMode: string }).inventoryFixtureMode = "hold"; });
    if (scenario.language === "en") await pageSize.press("1");
    else {
      await pageSize.press("Enter");
      await page.getByRole("option", { name: "100", exact: true }).press("Enter");
    }
    await expect.poll(latestQuery).toMatchObject({ limit: "100", offset: "0" });
    await expect(pageSize).toHaveCount(0);
    await expect(viewport).toBeFocused();
    await page.evaluate(() => window.dispatchEvent(new Event("release-page")));
    await expect(pageSize).toHaveText("100");
    await expect(viewport).toBeFocused();
    const trigger = await pageSize.elementHandle();
    for (const size of ["50", "100"]) {
      await viewport.evaluate(el => { el.scrollLeft = el.scrollWidth; });
      if (size === "100") await pageSize.press("1");
      else {
        await pageSize.press("Enter");
        await page.getByRole("option", { name: size, exact: true }).press("Enter");
      }
      await expect(pageSize).toHaveText(size);
      expect(await trigger.evaluate(el => el.isConnected)).toBe(true);
      await expect(viewport).toBeFocused();
      expect(await viewport.evaluate(el => el.scrollLeft)).toBe(0);
    }
    await pageSize.press("Enter");
    await page.keyboard.press("Escape");
    await expect(pageSize).toBeFocused();
    await page.locator('[data-column-sort-key="name"]').click();
    const ordering = JSON.stringify([{ field: "name", direction: "desc" }]);
    await expect.poll(latestQuery).toMatchObject({ ordering });
    // Column settings operate on the real persisted table preference owner.
    await page.getByRole("button", { name: strings.inventory.resources.columnSettings, exact: true }).click();
    const platform = page.getByRole("dialog").getByRole("checkbox", { name: /^(Platform|Платформа)$/ });
    const platformWasVisible = await platform.getAttribute("aria-checked") === "true";
    await platform.click();
    await expect(platform).toHaveAttribute("aria-checked", String(!platformWasVisible));
    await page.keyboard.press("Escape");
    const platformVisible = platformWasVisible ? 0 : 1;
    await expect(page.getByRole("columnheader", { name: /Platform|Платформа/ })).toHaveCount(platformVisible);
    await search.fill("no-fixture-match");
    const reset = page.getByRole("button", { name: strings.inventory.resources.resetQuery, exact: true });
    await expect(reset).toBeVisible();
    await page.getByRole("button", { name: strings.pagination.next, exact: true }).click();
    await expect.poll(latestQuery).toMatchObject({ offset: "100", ordering });
    await reset.focus();
    await reset.press("Enter");
    await expect(search).toBeVisible();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(reset).toHaveCount(0);
    await expect(page.getByText("Fixture device", { exact: true }).first()).toBeVisible();
    await expect(search).toBeFocused();
    await expect(page.getByRole("button", { name: strings.pagination.goToPage.replace("{{page}}", "1"), exact: true })).toHaveAttribute("aria-current", "page");
    await page.screenshot({ path: info.outputPath("reset-search-focus.png"), fullPage: true });
    // A fresh page-zero result may be served from the application's query cache.
    // Refresh observes the current query dimensions without changing them.
    await page.getByRole("button", { name: strings.refresh, exact: true }).click();
    await expect.poll(latestQuery).toMatchObject({ limit: "100", offset: "0", ordering });
    const query = await latestQuery();
    if (!query) throw new Error("Reset did not issue an inventory query");
    expect(new URL(page.url()).searchParams.get("ordering")).toBe(ordering);
    expect(query.search).toBeUndefined();
    expect(query.status).toBeUndefined();
    expect(await page.getByRole("columnheader", { name: /Platform|Платформа/ }).count()).toBe(platformVisible);
    await expect(page.getByRole("combobox", { name: strings.pagination.perPageLabel })).toHaveText("100");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}

for (const language of ["en", "ru"] as const) {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    test(`password and inventory feedback ${language} ${viewport.width}`, async ({ page }, testInfo) => {
      testInfo.setTimeout(60_000);
      await page.setViewportSize(viewport);
      await page.addInitScript(language => {
        Object.defineProperty(navigator, "language", { value: language });
        Object.defineProperty(navigator, "languages", { value: [language] });
        const original = window.fetch.bind(window);
        let attempt = 0;
        window.fetch = async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : String(input), location.href);
          if (url.origin !== location.origin) return original(input, init);
          if (url.pathname === "/api/v1/auth/me") {
            const response = await original(input, init);
            return new Response(JSON.stringify({ ...await response.json(), auth_source: "local" }), { headers: { "Content-Type": "application/json" } });
          }
          if (url.pathname === "/api/v1/user/settings/password") {
            attempt++;
            // The fixture controls completion without a timer or real credentials.
            await new Promise<void>(resolve => { Object.assign(window, { finishPasswordFixture: resolve }); });
            if (attempt <= 2) return new Response(JSON.stringify({ code: "VALIDATION_ERROR", message: "internal fixture diagnostic", trace_id: "fixture-trace" }), { status: attempt === 1 ? 400 : 500, headers: { "Content-Type": "application/json" } });
            return new Response(JSON.stringify({ user_id: "fixture-user", password_changed_at: "2026-10-13T00:00:00Z" }), { headers: { "Content-Type": "application/json" } });
          }
          if (url.pathname === "/api/v1/inventory/devices" && (url.searchParams.has("status") || url.searchParams.has("search"))) {
            return new Response(JSON.stringify({ items: [], total: 0, limit: 25, offset: 0 }), { headers: { "Content-Type": "application/json" } });
          }
          return original(input, init);
        };
      }, language);
      const strings = language === "en" ? en : ru;
      await page.goto("/user/settings");
      await expectRoutedPage(page);
      const current = page.locator("#account-current-password");
      const next = page.locator("#account-new-password");
      const confirm = page.locator("#account-confirm-password");
      const submit = page.getByRole("button", { name: strings.userSettings.changePassword, exact: true });
      await submit.click();
      await expect(current).toBeFocused();
      await expect(current).toHaveAttribute("aria-invalid", "true");
      await expect(current).toHaveAccessibleDescription(strings.userSettings.currentPasswordRequired);
      await current.fill("synthetic-current");
      await next.fill("short");
      await confirm.press("Enter");
      await expect(next).toBeFocused();
      await expect(next).toHaveAccessibleDescription(strings.userSettings.passwordTooShort);
      await next.fill("synthetic-next");
      await confirm.fill("synthetic-different");
      await confirm.press("Enter");
      await expect(confirm).toBeFocused();
      await expect(confirm).toHaveAccessibleDescription(strings.userSettings.passwordsDontMatch);
      await page.screenshot({ path: testInfo.outputPath("password-invalid.png"), fullPage: true });
      await confirm.fill("synthetic-next");
      for (let attempt = 0; attempt < 3; attempt++) {
        await confirm.press("Enter");
        await expect(page.getByRole("button", { name: strings.userSettings.passwordSaving })).toBeDisabled();
        await expect(current).toBeDisabled();
        await page.evaluate(() => (window as unknown as { finishPasswordFixture: () => void }).finishPasswordFixture());
        if (attempt < 2) {
          await expect(page.getByRole("alert").filter({ hasText: strings.userSettings.passwordChangeFailed })).toBeVisible();
          await expect(page.getByText("internal fixture diagnostic")).toHaveCount(0);
          // FormFieldControl removes aria-invalid when the field error clears.
          await expect(current).not.toHaveAttribute("aria-invalid", "true");
          await expect(submit).toBeEnabled();
        } else {
          await expect(current).toHaveValue("");
          await expect(next).toHaveValue("");
          await expect(confirm).toHaveValue("");
        }
      }
      await expect(page.locator("footer")).toContainText(strings.footer.demo);
      await page.goto("/inventory/resources?entity=Devices");
      await expectRoutedPage(page);
      const search = page.getByPlaceholder(strings.inventory.resources.searchPlaceholder.replace("{{entity}}", strings.inventory.resources.entities.Devices.other));
      await search.fill("no-fixture-match");
      await expect(page.getByText(strings.noResults, { exact: true })).toBeVisible();
      const reset = page.getByRole("button", { name: strings.inventory.resources.resetQuery, exact: true });
      await expect(reset).toBeVisible();
      await reset.focus();
      await expect(reset).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath("inventory-no-match.png"), fullPage: true });
      await reset.press("Enter");
      await expect(search).toHaveValue("");
      await expect(reset).toHaveCount(0);
      await expect(page.getByRole("heading", { level: 1, name: strings.inventory.resources.entities.Devices.other })).toBeVisible();
      if (viewport.width >= 768) {
        const status = page.getByRole("button", { name: /^(?:filter: status|фильтр: статус)$/i });
        await status.click();
        const planned = page.getByRole("dialog").getByRole("checkbox", { name: language === "en" ? "Planned" : "Планируется", exact: true });
        await planned.press("Space");
        await expect(planned).toBeChecked();
        await page.keyboard.press("Escape");
        await expect(status).toBeFocused();
        await expect(page.getByText(strings.noResults, { exact: true })).toBeVisible();
        await reset.click();
        await expect(reset).toHaveCount(0);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  }
}

test("inventory target repair authorized empty creation", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "language", { value: "en" });
    Object.defineProperty(navigator, "languages", { value: ["en"] });
    const original = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      if (url.origin === location.origin && url.pathname === "/api/v1/inventory/devices") {
        return Promise.resolve(new Response(JSON.stringify({ items: [], total: 0, limit: 50, offset: 0 }), { headers: { "Content-Type": "application/json" } }));
      }
      return original(input, init);
    };
  });
  await page.goto("/inventory/resources?entity=Devices");
  await expectRoutedPage(page);
  await expect(page.getByText("Create your first Device entry", { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath("authorized-empty.png"), fullPage: true });
  await page.getByRole("button", { name: "Add Device", exact: true }).click();
  await expect(page).toHaveURL(/\/inventory\/resources\/[^/]+\/new\?/);
  await expectRoutedPage(page);
});
