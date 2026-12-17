import { captureLayoutThemes, expect, expectEditorActionSize, expectRoutedPage, test } from "./fixtures";

const routes = [
  "/playbooks/catalog",
  "/playbooks/projects",
  "/playbooks/jobs",
  "/playbooks/settings",
  "/playbooks/settings/execution-environments",
  "/playbooks/settings/assignments",
  "/playbooks/settings/target-sets",
  "/playbooks/schedules",
  "/playbooks/runs",
  "/automation/secrets",
  "/observability",
  "/observability/sources/new",
  "/observability/metrics/new",
  "/observability/sets/new",
  "/observability/alert-sources/new",
  "/observability/external-targets/new",
] as const;

test("keeps external targets reachable and focuses the invalid address at 200% text", async ({ appPage: page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/observability/external-targets/new?lang=en");
  const add = page.getByRole("button", { name: "Add target", exact: true });
  await expect(add).toBeVisible();
  await page.addStyleTag({ content: "html {font-size: 200% !important}" });
  const preview = page.getByRole("button", { name: "Preview", exact: true });
  await preview.press("Enter");
  await expect(page.locator("#external-target-name")).toBeFocused();
  await page.locator("#external-target-name").fill("Test group");
  await page.locator("#external-target-exporter").click();
  await page.getByRole("option").first().click();
  await preview.press("Enter");
  const first = page.locator("#external-target-address-0");
  await expect(first).toBeFocused();
  await expect(first).toBeInViewport({ ratio: 1 });
  await first.fill("db:9100");
  await add.press("Enter");
  await expect(page.locator("#external-target-address-1")).toBeFocused();
  const remove = page.getByRole("button", { name: "Remove target" }).last();
  await remove.scrollIntoViewIfNeeded();
  await expect(remove).toBeInViewport({ ratio: 1 });
  await remove.press("Enter");
  await expect(first).toBeFocused();
  await expect(first).toHaveValue("db:9100");
  await remove.press("Enter");
  await expect(add).toBeFocused();
  expect(await page.getByRole("main").evaluate(main => main.scrollWidth - main.clientWidth)).toBeLessThanOrEqual(1);
});

test("saved jobs keep preparation visible without activating the row", async ({ appPage: page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto("/playbooks/catalog?source=own&lang=en");
  await page.getByRole("main").getByRole("link", { name: "Settings", exact: true }).click();
  await page.getByRole("main").getByRole("link", { name: "Jobs", exact: true }).click();
  const table = page.locator('[data-table-id="playbooks.jobTemplates"]');
  const prepare = table.getByRole("button", { name: "Prepare launch: Synthetic certificate check" });
  await expect(prepare).toBeVisible();
  await table.getByText("Synthetic certificate check", { exact: true }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  for (const scale of [100, 200]) {
    await page.evaluate(value => { document.documentElement.style.fontSize = `${value}%`; }, scale);
    const excess = await table.locator("[data-table-scroll-viewport]").evaluate(node => node.scrollWidth - node.clientWidth);
    expect(excess).toBeLessThanOrEqual(1);
    await prepare.press("Enter");
    const dialog = page.getByRole("dialog", { name: "Prepare launch" });
    await expect(dialog.getByRole("textbox", { name: /Message/ })).toHaveValue("Hello");
    const scrollOwners = await dialog.evaluate(frame =>
      [frame, frame.querySelector('[data-slot="scrollable-dialog-body"]')]
        .filter(node => node && node.scrollHeight > node.clientHeight + 1)
        .map(node => node?.getAttribute("data-slot")));
    expect(scrollOwners).toEqual([scale === 100 ? "scrollable-dialog-body" : "dialog-content"]);
    const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
    await cancel.focus();
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(prepare).toBeFocused();
  }
});

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "mobile", width: 390, height: 844 },
]) {
  test.describe(`automation and observability at ${viewport.name}`, () => {
    for (const route of routes) {
      test(`${route} exposes one readable page`, async ({ appPage: page }) => {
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
        await captureLayoutThemes(page, process.env.PWA105_PROOF_DIR,
          `${route.slice(1).replaceAll("/", "-")}-${viewport.name}`);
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
  });
}
