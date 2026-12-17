import { type Page } from "@playwright/test";
import { expect, test, waitForConnectionsPageReady } from "./fixtures";

interface RowGeometry {
  index: number;
  label: string;
  top: number;
  height: number;
}

/**
 * Row positions relative to the tree's scrollable content, so neither window
 * scrolling nor the tree's own scroll position can mask or fake a shift.
 */
async function treeRowGeometry(page: Page): Promise<RowGeometry[]> {
  return page.evaluate(() => {
    const scroller = document.querySelector<HTMLElement>(".connection-tree-scroll");
    if (!scroller) throw new Error("the connections tree scroller is not rendered");
    const contentTop = scroller.getBoundingClientRect().top - scroller.scrollTop;
    return [...document.querySelectorAll<HTMLElement>(".connection-tree-row")].map((row, index) => {
      const rect = row.getBoundingClientRect();
      return {
        index,
        label: (row.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 48),
        top: rect.top - contentTop,
        height: rect.height,
      };
    });
  });
}

function expectStableGeometry(before: RowGeometry[], after: RowGeometry[], phase: string) {
  expect(after.length, `${phase}: rendered row count`).toBe(before.length);
  for (const [index, row] of after.entries()) {
    const origin = before[index]!;
    expect.soft(Math.abs(row.top - origin.top), `${phase}: row ${index} (${origin.label}) moved`).toBeLessThanOrEqual(0.5);
    expect.soft(Math.abs(row.height - origin.height), `${phase}: row ${index} (${origin.label}) changed height`).toBeLessThanOrEqual(0.5);
  }
}

/** Host labels arrive after the first paint; only a repeated frame proves the tree has settled. */
async function settledTreeRowGeometry(page: Page): Promise<RowGeometry[]> {
  let previous = await treeRowGeometry(page);
  for (let attempt = 0; attempt < 20; attempt++) {
    await page.waitForTimeout(150);
    const current = await treeRowGeometry(page);
    const shape = (rows: RowGeometry[]) => JSON.stringify(rows.map(row => [row.top, row.height]));
    if (shape(current) === shape(previous)) return current;
    previous = current;
  }
  throw new Error("tree row geometry did not settle");
}

async function openTree(page: Page) {
  await page.goto("/connections?lang=en");
  await waitForConnectionsPageReady(page);
  const treeTab = page.getByRole("button", { name: "Tree", exact: true });
  if ((await treeTab.getAttribute("aria-pressed")) !== "true") await treeTab.click();
  await expect(page.locator(".connection-tree-row").first()).toBeVisible();
}

async function expectStableTreeRows(page: Page) {
  const target = page.locator(".connection-tree-row").filter({ hasText: "web-prod-01" }).first();
  await expect(target).toBeVisible();
  await target.scrollIntoViewIfNeeded();
  // The monitored row is the tallest host row: its metric cells must have
  // rendered before the baseline, otherwise a late label arrival would read
  // as a hover-induced move.
  await expect(target).toContainText("CPU utilization");
  await page.mouse.move(1, 1);
  const baseline = await settledTreeRowGeometry(page);

  const box = await target.boundingBox();
  expect(box, "the target row must have native geometry").not.toBeNull();
  await page.mouse.move(box!.x + 40, box!.y + box!.height / 2);
  const quickAction = target.getByRole("button", { name: /^(Connect|Quick actions|Other connection options)$/ }).first();
  await expect(quickAction, "hover must mount the lazy quick actions").toBeVisible();
  expectStableGeometry(baseline, await treeRowGeometry(page), "during hover");

  await page.mouse.move(1, 1);
  await expect(quickAction).toHaveCount(0);
  expectStableGeometry(baseline, await treeRowGeometry(page), "after pointer leave");

  await target.getByRole("button", { name: "web-prod-01", exact: true }).focus();
  await expect(quickAction).toBeVisible();
  expectStableGeometry(baseline, await treeRowGeometry(page), "during keyboard focus");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/[?&]host=/);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Selection may open the inspector, narrow the tree, or refresh host labels.
  // The activation contract is the routed host and a still-rendered row set;
  // the box assertions above already cover pointer/focus before activation.
  const selected = await treeRowGeometry(page);
  expect(selected.length).toBe(baseline.length);
  expect(selected.some(row => row.label.startsWith("web-prod-01"))).toBe(true);
}

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
]) {
  test(`tree rows keep their geometry through pointer and keyboard at ${viewport.name}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await openTree(page);
    await expectStableTreeRows(page);
  });
}

test.describe("wide coarse pointer", () => {
  // A tablet reports a coarse pointer above the md breakpoint; the menu trigger
  // keeps its 44 px touch target there, so the reserved row slot must match it.
  test.use({ hasTouch: true, viewport: { width: 1024, height: 900 } });

  test("tree rows keep their geometry with a coarse pointer", async ({ page }) => {
    await openTree(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await expectStableTreeRows(page);
  });
});

test("tree exposes one tab stop, arrow navigation and returns focus from the inspector", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await openTree(page);
  const tree = page.getByRole("tree", { name: "Tree", exact: true });
  await expect(tree).toBeVisible();
  const rows = page.locator(".connection-tree-row[role='treeitem']");
  expect(await rows.count()).toBeGreaterThan(1);
  for (const row of await rows.all()) {
    const level = Number(await row.getAttribute("aria-level"));
    expect(level).toBeGreaterThanOrEqual(1);
    expect(await row.getAttribute("aria-setsize")).toBeTruthy();
    expect(await row.getAttribute("aria-posinset")).toBeTruthy();
  }
  await expect(tree.locator("[data-tree-primary][tabindex='0']")).toHaveCount(1);

  const primaries = tree.locator("[data-tree-primary]");
  const first = rows.first().locator("[data-tree-primary]");
  const last = rows.last().locator("[data-tree-primary]");
  await first.focus();
  await expect(first).toBeFocused();
  await page.keyboard.press("End");
  await expect(last).toBeFocused();
  await page.keyboard.press("Home");
  await expect(first).toBeFocused();
  await expect(tree.locator("[data-tree-primary][tabindex='0']")).toHaveCount(1);

  const monitored = page.locator(".connection-tree-row").filter({ hasText: "web-prod-01" }).first();
  await expect(monitored).toContainText("CPU utilization");
  const baseline = await settledTreeRowGeometry(page);
  await page.keyboard.press("ArrowDown");
  await expect(primaries.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(first).toBeFocused();
  expectStableGeometry(baseline, await treeRowGeometry(page), "after arrow navigation");

  const firstRow = rows.first();
  if ((await firstRow.getAttribute("aria-expanded")) === "true") {
    await page.keyboard.press("ArrowLeft");
    await expect(firstRow).toHaveAttribute("aria-expanded", "false");
    await page.keyboard.press("ArrowRight");
    await expect(firstRow).toHaveAttribute("aria-expanded", "true");
  }

  const host = tree.getByRole("button", { name: "web-prod-01", exact: true });
  await host.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/[?&]host=/);
  const inspector = page.getByRole("complementary", { name: "web-prod-01", exact: true })
    .or(page.getByRole("dialog", { name: "web-prod-01", exact: true }));
  await expect(inspector).toBeVisible();
  await expect(inspector).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(inspector).toHaveCount(0);
  await expect(host).toBeFocused();
});
