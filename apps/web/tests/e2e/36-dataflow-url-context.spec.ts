import type { Page } from "@playwright/test";

import { captureLayoutThemes, expect, test } from "./fixtures";

/**
 * Dataflow topology context lives in the URL.
 *
 * The graph focus, neighbour page and existing filters are typed route
 * parameters, so searching for a node, inspecting one of its flows, then going
 * Back or reloading returns the same permitted centre. An endpoint that is
 * deleted, filtered out or not authorized is dropped only after the authorized
 * result has resolved.
 */

const DIAGRAM = "Flow diagram";
const DIAGRAM_VIEW = "Diagram";
const DATABASE = "db-primary-01";

async function focusDatabase(page: Page) {
  const search = page.getByRole("textbox", { name: "Find object" });
  await search.fill(DATABASE);
  const result = page.getByRole("button", { name: /^db-primary-01 · / });
  await result.focus();
  await page.keyboard.press("Enter");
  const centre = page.getByRole("button", { name: `Highlight connections for ${DATABASE}` });
  await expect(centre).toHaveAttribute("aria-pressed", "true");
  await expect(centre).toBeFocused();
  return centre;
}

test("focus, inspect, Back, Forward and reload keep the permitted topology context", async ({ appPage: page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const proof = process.env.PIP419_PROOF_DIR ?? testInfo.outputDir;

  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const topology = page.getByRole("region", { name: DIAGRAM, exact: true });
  await expect(topology).toBeVisible();
  const initialCentre = topology.getByRole("button", { name: /^Highlight connections for / }).and(page.locator('[aria-pressed="true"]'));
  await expect(initialCentre).not.toBeFocused();
  const centre = await focusDatabase(page);
  const focusedUrl = page.url();
  expect(focusedUrl).toContain("focus=");
  expect(focusedUrl).toContain("view=topology");
  await focusDatabase(page);
  expect(page.url()).toBe(focusedUrl);
  await captureLayoutThemes(page, proof, "topology-focused-1440");

  const bucket = topology.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows", exact: true });
  await bucket.click();
  const opener = topology.getByRole("button", { name: "Inspect Legacy replication 1" });
  await opener.click();
  const detail = page.getByRole("complementary", { name: "Legacy replication 1" });
  await expect(detail).toBeVisible();
  expect(page.url()).toContain("flow=");

  // Back closes the inspector, restores the opener and keeps the focused centre.
  await page.goBack();
  await expect(detail).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(page.url()).toBe(focusedUrl);
  await expect(centre).toHaveAttribute("aria-pressed", "true");

  // Forward reopens the same flow; Back returns to the same permitted context.
  await page.goForward();
  await expect(detail).toBeVisible();
  await page.goBack();
  await expect(detail).toHaveCount(0);
  expect(page.url()).toBe(focusedUrl);

  // Reload keeps the URL-owned centre instead of resetting to the default one.
  await page.reload();
  await expect(topology).toBeVisible();
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).not.toBeFocused();
  expect(page.url()).toContain("focus=");
  await captureLayoutThemes(page, proof, "topology-reloaded-1440");

  // A real refetch after the selection must not replace or clear it.
  await page.getByRole("link", { name: "Table", exact: true }).click();
  await page.getByRole("table").getByRole("button", { name: "Actions for Database health check 1", exact: true }).click();
  await page.getByRole("menuitem", { name: "Disable", exact: true }).click();
  await expect(page.getByRole("row").filter({ has: page.getByRole("button", { name: "Inspect Database health check 1", exact: true }) })).toContainText("Disabled");
  await page.getByRole("link", { name: DIAGRAM_VIEW, exact: true }).click();
  await expect(topology).toBeVisible();
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).not.toBeFocused();
  expect(page.url()).toBe(focusedUrl);
});

test("filtering out the diagram centre keeps the typed query and the other URL fields", async ({ appPage: page }) => {
  await page.goto("/inventory/dataflows?lang=en&view=topology#flows");
  await focusDatabase(page);
  const field = page.getByRole("textbox", { name: "Flow, endpoint or port…" });
  await field.pressSequentially("site dns");
  await expect(page).toHaveURL(url => !url.searchParams.has("focus") && url.searchParams.get("q") === "site dns"
    && url.searchParams.get("view") === "topology" && url.hash === "#flows");
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("site dns");
  await expect(page.getByRole("button", { name: "Highlight connections for Amsterdam Edge" })).toBeVisible();
  await page.reload();
  await expect(field).toHaveValue("site dns");
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).toHaveCount(0);
});

test("an unauthorized or deleted focus settles safely on the resolved result", async ({ appPage: page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const proof = process.env.PIP419_PROOF_DIR ?? testInfo.outputDir;

  await page.goto("/inventory/dataflows?lang=en&view=topology&focus=deleted-endpoint");
  const topology = page.getByRole("region", { name: DIAGRAM, exact: true });
  await expect(topology).toBeVisible();
  await expect(page.getByText("The focused endpoint is not in this result. Showing the most connected endpoint.")).toBeVisible();
  await expect(page).not.toHaveURL(/[?&]focus=/);
  // The default centre is a real authorized node, never the vanished identity.
  const pressed = topology.getByRole("button", { name: /^Highlight connections for / }).and(page.locator('[aria-pressed="true"]'));
  await expect(pressed).toHaveCount(1);
  await expect(pressed).not.toBeFocused();
  await captureLayoutThemes(page, proof, "topology-unavailable-focus-1440");
});

test("the narrow stack keeps the restored focus and keyboard path usable", async ({ appPage: page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 760 });
  const proof = process.env.PIP419_PROOF_DIR ?? testInfo.outputDir;

  await page.goto("/inventory/dataflows?lang=en&view=topology");
  const topology = page.getByRole("region", { name: DIAGRAM, exact: true });
  await expect(topology).toBeVisible();
  const centre = await focusDatabase(page);
  // Narrow layout is a readable stack, not a scaled canvas.
  await expect(topology.getByRole("region", { name: "Object neighborhood" }).locator("marker")).toHaveCount(0);

  await topology.getByRole("button", { name: "db-primary-01 → db-primary-01: 4 flows", exact: true }).click();
  const opener = topology.getByRole("button", { name: "Inspect Legacy replication 1" });
  await opener.click();
  const detail = page.getByRole("dialog", { name: "Legacy replication 1" });
  await expect(detail).toBeVisible();
  await page.goBack();
  await expect(detail).toHaveCount(0);
  await expect(opener).toBeFocused();
  await expect(centre).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  await expect(topology).toBeVisible();
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByRole("button", { name: `Highlight connections for ${DATABASE}` })).not.toBeFocused();
  await captureLayoutThemes(page, proof, "topology-focus-narrow-390");
});
