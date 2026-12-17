import type { Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

type Theme = "light" | "dark";
type FocusContour = "outline" | "ring";

const AUDIT_SEARCH = "Search event, name or ID...";
const DATAFLOW_SEARCH = "Flow, endpoint or port…";
const DATAFLOW_NAME = "Legacy replication 1";
const ENVIRONMENT_NAME = "Synthetic demo environment";
const ENVIRONMENT_SEARCH = "Search execution environments by name";

test("a closing confirmation cannot delete a reduced dataflow selection", async ({ appPage: page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    let reads = 0;
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      if (path === "/api/v1/inventory/dataflows/bulk-action") {
        document.body.dataset.unexpectedBulkAction = "true";
        return Response.json({}, { status: 403 });
      }
      const response = await fetch(request);
      if (path !== "/api/v1/inventory/dataflows" || ++reads !== 2) return response;
      const list = await response.json();
      return Response.json({ ...list, items: list.items.slice(1), total: list.total - 1 });
    };
  });
  await page.goto("/inventory/dataflows?view=list&lang=en");
  const rows = page.locator("tbody").getByRole("checkbox");
  await rows.nth(0).press("Space");
  await rows.nth(1).press("Space");
  const open = page.getByRole("region", { name: "2 selected" }).getByRole("button", { name: "Delete" });
  await open.press("Enter");
  const dialog = page.getByRole("alertdialog");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  const confirm = dialog.getByRole("button", { name: "Delete" });
  await confirm.focus();
  await page.clock.setFixedTime(new Date(Date.now() + 61_000));
  await confirm.evaluate(button => {
    // Activate on the closing frame, before a possible exit animation ends.
    const dialog = button.closest('[role="alertdialog"]')!;
    const observer = new MutationObserver(() => {
      if (dialog.getAttribute("data-state") === "closed") {
        observer.disconnect();
        (button as HTMLButtonElement).click();
      }
    });
    observer.observe(dialog, { attributes: true, attributeFilter: ["data-state"] });
    window.dispatchEvent(new Event("offline"));
    window.dispatchEvent(new Event("online"));
  });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("region", { name: "1 selected" }).getByRole("button", { name: "Delete" })).toBeFocused();
  await expect(page.locator("body")).not.toHaveAttribute("data-unexpected-bulk-action");
});

async function applyTheme(page: Page, theme: Theme) {
  await page.evaluate(value => {
    document.documentElement.classList.remove("light", "dark");
    document.documentElement.classList.add(value);
  }, theme);
}

/** Set a controlled field without taking focus away from an open preview. */
async function setValueBehindPreview(input: Locator, value: string) {
  await input.evaluate((element, next) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, next);
    element.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: next }));
  }, value);
}

function detailPane(page: Page, name: string, width: number): Locator {
  return width < 768
    ? page.getByRole("dialog", { name, exact: true })
    : page.getByRole("complementary", { name, exact: true });
}

async function filterOutRows(page: Page, search: Locator, path: string, parameter: string) {
  const query = "no-matching-preview-row";
  const pending = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === path && url.searchParams.get(parameter) === query;
  });
  await setValueBehindPreview(search, query);
  const response = await pending;
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ items: [] });
}

async function observeKeyboardFocus(page: Page, target: Locator, name: string, contour: FocusContour) {
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  await target.evaluate(async element => {
    await Promise.all(element.getAnimations().map(animation => animation.finished.catch(() => {})));
  });
  const observation = await target.evaluate(element => {
    const style = getComputedStyle(element);
    return {
      tag: element.tagName,
      label: element.getAttribute("aria-label"),
      text: element.textContent?.slice(0, 120) ?? "",
      visible: element.getClientRects().length > 0,
      focusVisible: element.matches(":focus-visible"),
      outlineStyle: style.outlineStyle,
      outlineWidth: Number.parseFloat(style.outlineWidth),
      outlineOffset: style.outlineOffset,
      shadow: style.boxShadow,
    };
  });
  expect(observation.focusVisible, `${name} must return under keyboard modality`).toBe(true);
  if (contour === "outline") {
    expect(observation.outlineStyle, `${name} needs a visible outline`).not.toBe("none");
    expect(observation.outlineWidth, `${name} outline must be visible`).toBeGreaterThanOrEqual(1);
  } else {
    expect(observation.shadow, `${name} needs a visible focus ring`).toMatch(/\b2px\b/);
  }
  await test.info().attach(name, { body: JSON.stringify(observation), contentType: "application/json" });
  const directory = process.env.PIPING_FOCUS_ARTIFACTS;
  if (directory) await page.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
}

async function observePointerFocus(page: Page, target: Locator, name: string) {
  await expect(target).toBeFocused();
  await expect(target).toBeInViewport();
  const observation = await target.evaluate(element => ({
    tag: element.tagName,
    label: element.getAttribute("aria-label"),
    text: element.textContent?.slice(0, 120) ?? "",
    visible: element.getClientRects().length > 0,
    focusVisible: element.matches(":focus-visible"),
  }));
  await test.info().attach(name, { body: JSON.stringify(observation), contentType: "application/json" });
  const directory = process.env.PIPING_FOCUS_ARTIFACTS;
  if (directory) await page.screenshot({ path: `${directory}/${name}.png`, animations: "disabled" });
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  for (const theme of ["light", "dark"] as const) {
    const variant = `${viewport.width}-${theme}`;
    test.describe(variant, () => {
      test.use({ viewport });

      test("audit details returns to the exact trigger by keyboard and pointer", async ({ appPage: page }) => {
        await page.goto("/audit-logs?lang=en");
        await applyTheme(page, theme);
        const dialog = page.getByRole("dialog", { name: "Audit Detail", exact: true });
        const details = page.getByRole("button", { name: "Details", exact: true }).first();
        await expect(details).toBeVisible();

        await details.focus();
        await page.keyboard.press("Enter");
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await observeKeyboardFocus(page, details, `audit-keyboard-${variant}`, "outline");

        await details.click();
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
        await expect(dialog).toHaveCount(0);
        await observePointerFocus(page, details, `audit-pointer-${variant}`);
      });

      test("audit falls back to search when the next read removes its row", async ({ appPage: page }) => {
        await page.goto("/audit-logs?lang=en");
        await applyTheme(page, theme);
        const dialog = page.getByRole("dialog", { name: "Audit Detail", exact: true });
        const details = page.getByRole("button", { name: "Details", exact: true }).first();
        await expect(details).toBeVisible();

        await details.focus();
        await page.keyboard.press("Enter");
        await expect(dialog).toBeVisible();

        await filterOutRows(page, page.getByPlaceholder(AUDIT_SEARCH), "/api/v1/audit/events", "q");
        await expect(page.getByRole("button", { name: "Details", exact: true, includeHidden: true })).toHaveCount(0);
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await observeKeyboardFocus(page, page.getByPlaceholder(AUDIT_SEARCH), `audit-anchor-${variant}`, "outline");
        await page.keyboard.press("Tab");
        const clear = page.locator('[data-audit-toolbar] [data-slot="search-input"]').getByRole("button", { name: "Clear" });
        await expect(clear).toBeFocused();
        await clear.press("Enter");
        await expect(page.getByPlaceholder(AUDIT_SEARCH)).toBeFocused();
        await expect(page.getByPlaceholder(AUDIT_SEARCH)).toHaveValue("");
        await page.keyboard.press("Tab");
        await expect(page.getByRole("combobox", { name: "Channel", exact: true })).toBeFocused();
      });

      test("execution environment details returns to the exact action and then to the region when its row is gone", async ({ appPage: page }) => {
        await page.goto("/playbooks/settings/execution-environments?lang=en");
        await applyTheme(page, theme);
        const dialog = page.getByRole("dialog", { name: ENVIRONMENT_NAME, exact: true });
        const trigger = page.getByRole("button", { name: ENVIRONMENT_NAME, exact: true });
        const row = page.locator("tr").filter({ hasText: ENVIRONMENT_NAME });
        await expect(trigger).toBeVisible();
        await expect(row).toBeVisible();

        await trigger.press("Enter");
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await observeKeyboardFocus(page, trigger, `environment-keyboard-${variant}`, "outline");

        await trigger.click();
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", { name: "Close", exact: true }).last().click();
        await expect(dialog).toHaveCount(0);
        await observePointerFocus(page, trigger, `environment-pointer-${variant}`);

        await trigger.press("Enter");
        await expect(dialog).toBeVisible();

        const search = page.getByRole("textbox", { name: ENVIRONMENT_SEARCH, includeHidden: true });
        await filterOutRows(page, search, "/api/v1/playbooks/execution-environments", "search");
        await expect(row).toHaveCount(0);
        await expect(dialog).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await observeKeyboardFocus(page, page.getByRole("region", { name: "Execution environments", exact: true }), `environment-anchor-${variant}`, "ring");
        await page.keyboard.press("Tab");
        await expect(page.getByRole("textbox", { name: ENVIRONMENT_SEARCH })).toBeFocused();
      });

      test("dataflow table returns to the exact opener by keyboard", async ({ appPage: page }) => {
        await page.goto("/inventory/dataflows?lang=en&view=list");
        await applyTheme(page, theme);
        const opener = page.getByRole("table").getByRole("button", { name: `Inspect ${DATAFLOW_NAME}`, exact: true });
        await expect(opener).toBeVisible();
        const detail = detailPane(page, DATAFLOW_NAME, viewport.width);
        if (viewport.width >= 768) await expect(page.getByRole("dialog")).toHaveCount(0);

        await opener.focus();
        await page.keyboard.press("Enter");
        await expect(detail).toBeVisible();
        await expect(detail.getByRole("heading", { name: DATAFLOW_NAME, exact: true })).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(detail).toHaveCount(0);
        await observeKeyboardFocus(page, opener, `dataflow-table-keyboard-${variant}`, "outline");
      });

      test("dataflow table returns to the exact opener by pointer", async ({ appPage: page }) => {
        await page.goto("/inventory/dataflows?lang=en&view=list");
        await applyTheme(page, theme);
        const opener = page.getByRole("table").getByRole("button", { name: `Inspect ${DATAFLOW_NAME}`, exact: true });
        await expect(opener).toBeVisible();
        const detail = detailPane(page, DATAFLOW_NAME, viewport.width);

        await opener.click();
        await expect(detail).toBeVisible();
        await detail.getByRole("button", { name: "Close", exact: true }).click();
        await expect(detail).toHaveCount(0);
        await observePointerFocus(page, opener, `dataflow-table-pointer-${variant}`);
      });

      test("dataflow topology returns to the exact inspect button", async ({ appPage: page }) => {
        await page.goto("/inventory/dataflows?lang=en&view=topology");
        await applyTheme(page, theme);
        await page.getByRole("textbox", { name: "Find object" }).fill("db-primary-01");
        await page.getByRole("button", { name: /^db-primary-01 · / }).press("Enter");
        const diagram = page.getByRole("region", { name: "Flow diagram", exact: true });
        await expect(diagram.getByRole("button", { name: "Highlight connections for db-primary-01" })).toHaveAttribute("aria-pressed", "true");
        await diagram.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows", exact: true }).click();
        const opener = diagram.getByRole("button", { name: `Inspect ${DATAFLOW_NAME}`, exact: true });
        await expect(opener).toBeVisible();
        const detail = detailPane(page, DATAFLOW_NAME, viewport.width);

        await opener.focus();
        await page.keyboard.press("Enter");
        await expect(detail).toBeVisible();
        await expect(detail.getByRole("heading", { name: DATAFLOW_NAME, exact: true })).toBeFocused();
        await page.keyboard.press("Escape");
        await expect(detail).toHaveCount(0);
        await observeKeyboardFocus(page, opener, `dataflow-topology-${variant}`, "outline");
      });

      test("dataflow falls back to search when a query removes the opened row", async ({ appPage: page }) => {
        await page.goto("/inventory/dataflows?lang=en&view=list");
        await applyTheme(page, theme);
        const opener = page.getByRole("table").getByRole("button", { name: `Inspect ${DATAFLOW_NAME}`, exact: true });
        const detail = detailPane(page, DATAFLOW_NAME, viewport.width);
        const search = page.getByRole("textbox", { name: DATAFLOW_SEARCH, includeHidden: true });
        await expect(opener).toBeVisible();

        await opener.focus();
        await page.keyboard.press("Enter");
        await expect(detail).toBeVisible();
        await expect(detail.getByRole("heading", { name: DATAFLOW_NAME, exact: true })).toBeFocused();
        await setValueBehindPreview(search, "zzz-no-flow");
        await expect(page.getByRole("button", { name: `Inspect ${DATAFLOW_NAME}`, includeHidden: true })).toHaveCount(0);
        await expect(detail).toBeVisible();

        await page.keyboard.press("Escape");
        await expect(detail).toHaveCount(0);
        await observeKeyboardFocus(page, search, `dataflow-anchor-${variant}`, "outline");
      });
    });
  }
}
