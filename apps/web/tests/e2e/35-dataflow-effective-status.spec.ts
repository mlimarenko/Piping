import type { Locator, Page } from "@playwright/test";

import { apiRequest, captureLayoutThemes, expect, test } from "./fixtures";

const LEGACY_GROUP = "group-legacy-0000-0000-0000-000000000003";
const DATABASE = "db-primary-01";
const DATABASE_ID = "00000000-0000-4000-8001-000000000002";
const MIN_TEXT_CONTRAST = 4.5;

interface ContrastSample {
  label: string;
  text: string;
  ratio: number;
  foreground: string;
  background: string;
}

async function setTheme(page: Page, theme: "light" | "dark") {
  await page.evaluate(async value => {
    document.documentElement.classList.remove("light", "dark");
    document.documentElement.classList.add(value);
    await Promise.allSettled(document.getAnimations()
      .filter(animation => animation instanceof CSSTransition)
      .map(animation => animation.finished));
  }, theme);
}

/**
 * Measure the rendered text colour against the composited background behind it:
 * every ancestor fill, including the selected-row and badge tints, is folded
 * into one opaque colour before the WCAG ratio is calculated.
 */
async function measureTextContrast(target: Locator, label: string): Promise<ContrastSample> {
  return target.evaluate((element, name) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const parse = (value: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = "#000";
      context.fillStyle = value;
      context.fillRect(0, 0, 1, 1);
      const [r = 0, g = 0, b = 0, alpha = 255] = context.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: alpha / 255 };
    };
    const over = (foreground: { r: number; g: number; b: number; a: number }, background: { r: number; g: number; b: number }) => ({
      r: foreground.r * foreground.a + background.r * (1 - foreground.a),
      g: foreground.g * foreground.a + background.g * (1 - foreground.a),
      b: foreground.b * foreground.a + background.b * (1 - foreground.a),
      a: 1,
    });
    const luminance = (color: { r: number; g: number; b: number }) => {
      const channel = (value: number) => {
        const normalized = value / 255;
      return normalized <= 0.04045 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4;
      };
      return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b);
    };
    const ratio = (first: { r: number; g: number; b: number }, second: { r: number; g: number; b: number }) => {
      const one = luminance(first);
      const two = luminance(second);
      return (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
    };
    const chain: Element[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) chain.unshift(node);
    let background = { r: 255, g: 255, b: 255, a: 1 };
    for (const node of chain) {
      const own = parse(getComputedStyle(node).backgroundColor);
      if (own.a > 0) background = over(own, background);
    }
    const foreground = over(parse(getComputedStyle(element).color), background);
    const format = (color: { r: number; g: number; b: number }) => [color.r, color.g, color.b].map(value => Math.round(value)).join(", ");
    return {
      label: name,
      text: element.textContent?.trim() ?? "",
      ratio: ratio(foreground, background),
      foreground: format(foreground),
      background: format(background),
    };
  }, label);
}

function expectContrast(samples: readonly ContrastSample[]) {
  for (const sample of samples) {
    expect(sample.ratio, `${sample.label}: "${sample.text}" ${sample.foreground} on ${sample.background}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST);
  }
}

async function measureSelectedRow(page: Page, bucket: Locator, rowName: string, status: string) {
  const row = bucket.getByRole("button", { name: rowName, exact: true });
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "true");
  const samples: ContrastSample[] = [];
  for (const theme of ["light", "dark"] as const) {
    await setTheme(page, theme);
    samples.push(await measureTextContrast(row.getByText(status, { exact: true }), `selected-row-${status.toLowerCase()}-${theme}`));
  }
  await setTheme(page, "light");
  return samples;
}

async function measureStatusLabels(page: Page, internal: Locator, bucket: Locator, selected: boolean) {
  const samples: ContrastSample[] = [];
  for (const theme of ["light", "dark"] as const) {
    await setTheme(page, theme);
    samples.push(await measureTextContrast(
      internal.getByText("Mixed statuses", { exact: true }),
      `internal-status-${selected ? "selected-" : ""}${theme}`,
    ));
    if (!selected) {
      samples.push(await measureTextContrast(internal.getByText("4 flows", { exact: true }), `internal-count-${theme}`));
      for (const status of ["Active", "Draft", "Disabled"] as const) {
        samples.push(await measureTextContrast(
          bucket.getByText(status, { exact: true }).first(),
          `bucket-${status.toLowerCase()}-${theme}`,
        ));
      }
    }
  }
  await setTheme(page, "light");
  return samples;
}

/** Every rendered leaf label must stay inside its control and must not be ellipsized. */
async function expectLabelsUnclipped(scope: Locator, label: string) {
  const violations = await scope.evaluate((root, name) => {
    const problems: Array<{ text: string; reason: string }> = [];
    for (const element of root.querySelectorAll("span, h2, h3")) {
      if (element.children.length > 0) continue;
      if (element.closest("[aria-hidden='true'], .sr-only")) continue;
      const text = element.textContent?.trim();
      if (!text) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) continue;
      const style = getComputedStyle(element);
      if (style.textOverflow === "ellipsis") {
        problems.push({ text, reason: "text-overflow: ellipsis" });
        continue;
      }
      const clipped = (element.clientWidth > 0 && element.scrollWidth > element.clientWidth + 1)
        || (element.clientHeight > 0 && element.scrollHeight > element.clientHeight + 1);
      if (clipped) {
        problems.push({ text, reason: `scroll ${element.scrollWidth}x${element.scrollHeight} > client ${element.clientWidth}x${element.clientHeight}` });
        continue;
      }
      const container = element.closest("button, li, section, h2, h3");
      if (!container) continue;
      const bounds = container.getBoundingClientRect();
      if (bounds.width === 0 || bounds.height === 0) continue;
      if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1
        || rect.top < bounds.top - 1 || rect.bottom > bounds.bottom + 1) {
        problems.push({ text, reason: `outside ${container.tagName.toLowerCase()}` });
      }
    }
    return { name, problems };
  }, label);
  expect(violations.problems, `${violations.name}: ${JSON.stringify(violations.problems)}`).toEqual([]);
}

async function selectDatabase(page: Page) {
  const search = page.getByRole("textbox", { name: "Find object" });
  await search.fill(DATABASE);
  const result = page.getByRole("button", { name: `${DATABASE} · Device`, exact: true });
  await result.focus();
  await page.keyboard.press("Enter");
  const centre = page.getByRole("button", { name: `Highlight connections for ${DATABASE}` });
  await expect(centre).toHaveAttribute("aria-pressed", "true");

  await expect(centre).toBeFocused();
  await expect(page.getByRole("tooltip"), "focus must not open a UUID tooltip").toHaveCount(0);
  await expect(page.getByText(DATABASE_ID), "the focused name must not expose its UUID").toHaveCount(0);
  await centre.hover();
  await page.clock.fastForward(800);
  await expect(page.getByRole("tooltip"), "hover must not open a UUID tooltip").toHaveCount(0);
  await expect(page.getByText(DATABASE_ID), "the hovered name must not expose its UUID").toHaveCount(0);
}

test("graph, internal flow and drilldown use effective status and survive a real refetch", async ({ appPage: page }, testInfo) => {
  await page.clock.install();
  await page.setViewportSize({ width: 1440, height: 900 });
  const proof = process.env.PIP416_PROOF_DIR ?? testInfo.outputDir;

  // The rendered scenario exists in the API the page reads, not only in a unit fixture.
  const seeded = await apiRequest(page, "GET", "/api/v1/inventory/dataflows", { params: { limit: 100 } });
  expect(seeded.ok()).toBe(true);
  const { items } = (await seeded.json()) as { items: Array<Record<string, unknown>> };
  expect(items).toContainEqual(expect.objectContaining({
    name: "Legacy replication 1", status: "active", effective_status: "disabled", blocked_by_group_id: LEGACY_GROUP,
  }));

  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const topology = page.getByRole("region", { name: "Flow diagram", exact: true });
  await expect(topology).toBeVisible();
  await selectDatabase(page);

  // The centre object owns four flows, so the control aggregates their
  // effective statuses instead of naming one of them.
  const internal = topology.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows", exact: true });
  await expect(internal).toBeVisible();
  await expect(internal).toContainText("Mixed statuses");
  const bucket = topology.getByRole("region", { name: "Flows", exact: true });

  const contrast = await measureStatusLabels(page, internal, bucket, false);
  await expectLabelsUnclipped(topology, "diagram labels at 1440");

  await internal.click();
  await expect(internal).toHaveAttribute("aria-pressed", "true");
  contrast.push(...await measureStatusLabels(page, internal, bucket, true));

  // Selecting a flow row opens the inspector and marks the row. The status
  // badge must keep its text contrast on that selected surface too.
  contrast.push(...await measureSelectedRow(page, bucket, "Inspect Database health check 1", "Active"));
  const activeDetail = page.getByRole("complementary", { name: "Database health check 1" });
  await expect(activeDetail).toBeVisible();
  await activeDetail.getByRole("button", { name: "Close" }).click();
  await expect(activeDetail).toHaveCount(0);

  expectContrast(contrast);
  await testInfo.attach("status-contrast.json", { body: JSON.stringify(contrast, null, 2), contentType: "application/json" });

  await expect(bucket.getByRole("button", { name: "Inspect Legacy replication 1" })).toContainText("Disabled");
  await expect(bucket.getByRole("button", { name: "Inspect Legacy replication 1" })).toContainText("5432");
  await expect(bucket.getByRole("button", { name: "Inspect Database health check 1" })).toContainText("Active");
  await expect(bucket.getByRole("button", { name: "Inspect Database health check 2" })).toContainText("Draft");

  await topology.scrollIntoViewIfNeeded();
  await captureLayoutThemes(page, proof, "topology-selected-bucket-1440");

  await bucket.getByRole("button", { name: "Inspect Legacy replication 1" }).click();
  const detail = page.getByRole("complementary", { name: "Legacy replication 1" });
  await expect(detail.getByText("Disabled", { exact: true })).toBeVisible();
  await expect(detail.getByText("Blocked by group: Paused legacy")).toBeVisible();
  await detail.getByRole("button", { name: "Close" }).click();
  await expect(detail).toHaveCount(0);

  // Real refetch: disable one active flow through the product action, which
  // invalidates the dataflow query the graph reads.
  await page.getByRole("link", { name: "Table", exact: true }).click();
  await expect(page).toHaveURL(/view=list/);
  await page.getByRole("table").getByRole("button", { name: "Actions for Database health check 1", exact: true }).click();
  await page.getByRole("menuitem", { name: "Disable", exact: true }).click();
  await expect(page.getByRole("row").filter({ has: page.getByRole("button", { name: "Inspect Database health check 1", exact: true }) })).toContainText("Disabled");

  await page.getByRole("link", { name: "Diagram", exact: true }).click();
  await expect(topology).toBeVisible();
  await selectDatabase(page);
  const afterRefetch = topology.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows", exact: true });
  await expect(afterRefetch).toBeVisible();
  await expect(afterRefetch).toContainText("Mixed statuses");

  await afterRefetch.click();
  await expect(afterRefetch).toHaveAttribute("aria-pressed", "true");
  const afterBucket = topology.getByRole("region", { name: "Flows", exact: true });
  await expect(afterBucket.getByRole("button", { name: "Inspect Database health check 1" })).toContainText("Disabled");
  await expect(afterBucket.getByRole("button", { name: "Inspect Legacy replication 1" })).toContainText("Disabled");
  await topology.scrollIntoViewIfNeeded();
  await captureLayoutThemes(page, proof, "topology-after-refetch-1440");
});

test("constrained viewport keeps status readable and the graph keyboard operable", async ({ appPage: page }, testInfo) => {
  await page.clock.install();
  await page.setViewportSize({ width: 390, height: 760 });
  const proof = process.env.PIP416_PROOF_DIR ?? testInfo.outputDir;

  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const topology = page.getByRole("region", { name: "Flow diagram", exact: true });
  await expect(topology).toBeVisible();
  await selectDatabase(page);

  // Narrow layout is a readable stack: no scaled SVG, but the same status data.
  const canvas = topology.getByRole("region", { name: "Object neighborhood" });
  await expect(canvas.locator("marker")).toHaveCount(0);
  const internal = topology.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows", exact: true });
  await expect(internal).toBeVisible();
  await expect(internal).toContainText("Mixed statuses");
  await expect(topology.getByRole("button", { name: "app-node-02 → db-primary-01: 2 flows", exact: true })).toBeVisible();
  const bucket = topology.getByRole("region", { name: "Flows", exact: true });
  const contrast = await measureStatusLabels(page, internal, bucket, false);
  await expectLabelsUnclipped(topology, "diagram labels at 390");

  // Keyboard: the bucket opens from Enter, then the canvas keeps focus and its
  // own arrow keys pan the neighbourhood without a pointer.
  await internal.focus();
  await page.keyboard.press("Enter");
  contrast.push(...await measureStatusLabels(page, internal, bucket, true));
  expectContrast(contrast);
  await expectLabelsUnclipped(topology, "selected diagram labels at 390");
  await testInfo.attach("status-contrast-narrow-390.json", { body: JSON.stringify(contrast, null, 2), contentType: "application/json" });
  await expect(bucket.getByRole("button", { name: "Inspect Legacy replication 1" })).toContainText("Disabled");
  await expect(bucket.getByRole("button", { name: "Inspect Legacy replication 1" })).toContainText("5432");
  await captureLayoutThemes(page, proof, "topology-narrow-390");

  await canvas.focus();
  await expect(canvas).toBeFocused();
  const before = await canvas.evaluate(element => element.scrollTop);
  await page.keyboard.press("ArrowDown");
  await expect.poll(() => canvas.evaluate(element => element.scrollTop)).toBeGreaterThan(before);
  await page.keyboard.press("ArrowUp");
  await expect.poll(() => canvas.evaluate(element => element.scrollTop)).toBe(before);
});
