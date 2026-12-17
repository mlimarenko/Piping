import { mkdir } from "node:fs/promises";
import { expect, test } from "./fixtures";

for (const width of [1440, 320]) {
  for (const theme of ["light", "dark"]) {
    test(`inventory selects keyboard and focus at ${width}px in ${theme}`, async ({ appPage: page }, testInfo) => {
      const consoleErrors: string[] = [];
      page.on("console", (message) => {
        const missingDemoConfig = message.location().url.endsWith("/rendered-config")
          && message.text().includes("404 (Not Found)");
        if (message.type() === "error" && !missingDemoConfig) {
          consoleErrors.push(message.text());
        }
      });
      page.on("pageerror", (error) => consoleErrors.push(error.message));
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/inventory/resources/Devices/00000000-0000-4000-8001-000000000005?lang=en");
      await page.evaluate((value) => {
        document.documentElement.classList.remove("light", "dark");
        document.documentElement.classList.add(value);
      }, theme);
      const filter = page.getByRole("combobox", { name: "Filter BGP sessions by mode" });
      await expect(filter).toBeVisible();
      await filter.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("option", { name: "Listen prefix", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(filter).toBeFocused();
      await expect(filter).toContainText("All modes");
      await filter.press("Enter");
      await page.getByRole("option", { name: "Listen prefix", exact: true }).click();
      await expect(filter).toContainText("Listen prefix");
      const grouping = page.getByRole("combobox", { name: "Group by" });
      await grouping.press("Enter");
      await page.getByRole("option", { name: "Site", exact: true }).click();
      await expect(grouping).toContainText("Site");
      await page.reload();
      await expect(grouping).toContainText("Site");
      await page.evaluate((value) => {
        document.documentElement.classList.remove("light", "dark");
        document.documentElement.classList.add(value);
      }, theme);
      await page.getByRole("button", { name: "Add BGP session" }).click();
      const mode = page.getByRole("combobox", { name: "BGP session mode" });
      await mode.press("Enter");
      await page.getByRole("option", { name: "Listen prefix (remote prefix)" }).click();
      await expect(page.getByPlaceholder("Remote Prefix UUID")).toBeVisible();
      await expect(page.getByPlaceholder("Remote IP UUID")).toHaveCount(0);
      const evidence = process.env.PIPING_QA_EVIDENCE;
      if (evidence) await mkdir(evidence, { recursive: true });
      await page.screenshot({ path: evidence ? `${evidence}/device-${width}-${theme}.png` : testInfo.outputPath("device.png"), fullPage: true, animations: "disabled" });
      expect(consoleErrors).toEqual([]);
    });
  }
}
