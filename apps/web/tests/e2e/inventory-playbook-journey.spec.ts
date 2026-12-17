import { expect, expectRoutedPage, openActionsMenu, test } from "./fixtures";

const targetId = "00000000-0000-4000-8001-000000000001";

for (const scenario of [
  { lang: "en", width: 1440, height: 900, edit: "Edit", save: "Save Changes", prepare: "Prepare launch" },
  { lang: "ru", width: 390, height: 844, edit: "Редактировать", save: "Сохранить изменения", prepare: "Подготовить запуск" },
] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`inventory to playbook preparation: ${scenario.lang} ${theme}`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: scenario.width, height: scenario.height });
      const playbookMutations: string[] = [];
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith("/api/v1/playbooks/") && request.method() !== "GET") {
          playbookMutations.push(`${request.method()} ${path}`);
        }
      });

      await page.goto(`/inventory/resources?entity=Devices&lang=${scenario.lang}`);
      await expectRoutedPage(page);
      await page.evaluate(value => {
        document.documentElement.classList.remove("light", "dark");
        document.documentElement.classList.add(value);
      }, theme);
      const search = page.getByPlaceholder(/search|поиск/i).first();
      await search.fill("web-prod-01");
      await expect.poll(() => new URL(page.url()).searchParams.get("q")).toBe("web-prod-01");
      await expect(page.getByRole("table").getByRole("row")).toHaveCount(2);
      const row = page.getByRole("row").filter({ hasText: "web-prod-01" });
      await expect(row).toBeVisible();
      const actions = row.getByRole("button", { name: /^(actions|действия):/i });
      const menu = await openActionsMenu(page, actions);
      await menu.getByRole("menuitem", { name: scenario.edit, exact: true }).click();
      await expect(page).toHaveURL(/\/inventory\/resources\/Devices\/[^/]+\/edit/);
      const editor = page.getByTestId("entity-editor-page");
      await expect(editor).toBeVisible();
      const name = editor.getByPlaceholder(/enter name|введите имя/i).first();
      await expect(name).toHaveValue("web-prod-01");
      await name.fill("web-prod-01 journey");
      await editor.getByRole("button", { name: scenario.save, exact: true }).click();
      await expect(page).toHaveURL(/\/inventory\/resources(?:\?|$)/);
      await expect(search).toHaveValue("web-prod-01");
      const savedRow = page.getByRole("row").filter({ hasText: "web-prod-01 journey" });
      await expect(savedRow).toBeVisible();
      await savedRow.getByRole("checkbox", { name: new RegExp(targetId) }).check();
      const prepare = page.getByRole("button", { name: scenario.prepare, exact: true });
      await expect(prepare).toBeEnabled();
      const header = page.locator('[data-slot="app-header"]');
      await expect(header).toBeVisible();
      await expect(page.locator("html")).toHaveClass(new RegExp(`\\b${theme}\\b`));
      expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath("inventory.png"), animations: "disabled" });
      await prepare.press("Enter");

      const dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("heading", { name: scenario.prepare })).toBeVisible();
      await expect(dialog.getByText("web-prod-01 journey", { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("preparation.png"), animations: "disabled" });
      expect(playbookMutations).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(prepare).toBeFocused();
      await expect(search).toHaveValue("web-prod-01");
      await expect(savedRow.getByRole("checkbox", { name: new RegExp(targetId) })).toBeChecked();
      expect(playbookMutations).toEqual([]);
    });
  }
}
