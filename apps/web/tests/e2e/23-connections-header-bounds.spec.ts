import { mkdir } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { apiRequest, captureLayoutThemes, expect, test } from "./fixtures";
import { HOST_CARD_LAYOUT_KEYS } from "../../src/shared/settings/hostCardLayout";

async function setHostFixture(page: Page, fixture: { name: string } | { readOnly: true }) {
  await page.addInitScript(fixture => {
    const wrap = (original: typeof window.fetch): typeof window.fetch => async (...args) => {
      const response = await original(...args);
      const input = args[0];
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, location.href);
      if (url.origin !== location.origin || !response.ok) return response;
      if ("name" in fixture && url.pathname === "/api/v1/connections/targets") {
        const data = await response.json();
        data.items[0].name = fixture.name;
        return Response.json(data, { status: response.status, headers: response.headers });
      }
      if ("readOnly" in fixture && url.pathname === "/api/v1/auth/me") {
        const user = await response.json();
        const capabilities = ["CONNECTION_TARGET", "INVENTORY"].map(resource_type => ({ action: "READ", resource_type }));
        return Response.json({ ...user, roles: [], capabilities, ui_capabilities: [] }, { status: response.status, headers: response.headers });
      }
      return response;
    };
    // Preserve the fixture when MSW replaces fetch during boot.
    let current = wrap(window.fetch.bind(window));
    Object.defineProperty(window, "fetch", { configurable: true, get: () => current, set: value => { current = wrap(value); } });
  }, fixture);
}

test("desktop pane controls fit the supported 128px pane width", async ({ page }) => {
  await page.routeWebSocket(/\/header-proof\//, socket => {
    socket.onMessage(message => socket.send(message));
    socket.send("Header fixture ready\r\n");
  });
  await page.addInitScript(() => {
    (window as Window & { __PIPING_DETACHED_GROUP_HANDOFF__?: unknown }).__PIPING_DETACHED_GROUP_HANDOFF__ = [{
      sessionId: "header-proof-1", hostId: "header-proof-1", hostName: "Local terminal",
      protocol: "ssh", websocketUrl: "ws://127.0.0.1:4277/header-proof/1",
    }];
  });
  await page.setViewportSize({ width: 1000, height: 700 });
  await page.goto("/connections/detached-group?ids=header-proof-1");
  const workspace = page.getByTestId("session-workspace");
  await workspace.getByRole("button", { name: "Session and panel actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Split side by side", exact: true }).click();
  await workspace.getByRole("button", { name: "Pane 1 actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Split side by side", exact: true }).click();
  await workspace.getByRole("separator", { name: "Resize session panes" }).last().press("Home");
  const viewer = workspace.locator("[data-session-pane-viewer]");
  await expect.poll(async () => Math.round((await viewer.boundingBox())!.width)).toBe(128);
  const pane = (await viewer.boundingBox())!;
  const selector = workspace.getByRole("combobox", { name: "Session in pane 1", exact: true });
  const header = selector.locator("..");
  await expect(header.getByTestId("session-health-bar")).toBeVisible();
  const controls = header.locator("button:visible");
  for (const control of await controls.all()) {
    const box = (await control.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(pane.x);
    expect(box.x + box.width, await control.getAttribute("aria-label") ?? "control right edge").toBeLessThanOrEqual(pane.x + pane.width + 1);
  }
  expect((await selector.boundingBox())!.width, "session selector remains usable").toBeGreaterThanOrEqual(40);
  await captureLayoutThemes(page, process.env.PWA117_PROOF_DIR, "session-min-width");
  await header.getByRole("button", { name: "Pane 1 actions", exact: true }).click();
  await page.getByRole("menuitem", { name: "Maximize pane", exact: true }).click();
  await expect(workspace.getByRole("button", { name: "Restore panes", exact: true })).toBeVisible();
});

for (const view of ["cards", "tree"] as const) {
test(`long target identity cannot starve ${view} inspector content in a short viewport`, async ({ page }) => {
  const longName = "long-target-".repeat(20);
  await setHostFixture(page, { name: longName });
  await page.setViewportSize({ width: 390, height: 300 });
  await page.goto("/connections");
  if (view === "tree") {
    await page.getByRole("button", { name: "Tree", exact: true }).click();
  }
  await page.getByRole("button", { name: new RegExp(longName) }).click();
  const inspector = page.getByRole("dialog", { name: longName, exact: true });
  await expect(inspector).toBeVisible();
  const section = inspector.locator("section").first();
  const body = section.locator(":scope > .overflow-y-auto");
  expect((await body.boundingBox())!.height, "details retain a usable scrolling viewport").toBeGreaterThanOrEqual(100);
  const contentAction = inspector.getByRole("button", { name: /^Placement and role$/ });
  await contentAction.scrollIntoViewIfNeeded();
  await expect(contentAction).toBeInViewport();
  await contentAction.click();
  await expect(contentAction).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => body.evaluate(element => element.scrollHeight - element.clientHeight)).toBeGreaterThan(0);
  await expect.poll(() => body.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await captureLayoutThemes(page, process.env.PWA117_PROOF_DIR, `inspector-long-identity-${view}`);
  const close = section.getByRole("button", { name: "Close", exact: true });
  await close.scrollIntoViewIfNeeded();
  await expect(close).toBeInViewport();
});
}

for (const view of ["cards", "tree", "table"] as const) {
  for (const width of [1440, 320]) {
    test.describe(`${view} ${width}px header`, () => {
    test.use({ hasTouch: width === 320, isMobile: width === 320 });
    test(`host inspector header works in ${view} at ${width}px`, async ({ page }) => {
      const name = "long-target-name-".repeat(4);
      await setHostFixture(page, { name });
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/connections?lang=en");
      await page.getByRole("group", { name: /Workspace view/i })
        .getByRole("button", { name: { tree: "Tree", cards: "Cards", table: "Table" }[view], exact: true }).click();
      const opener = page.getByRole("button", { name: new RegExp(name) }).first();
      expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(width === 320);
      await opener.focus();
      await page.keyboard.press("Enter");
      const header = page.locator("header").filter({ has: page.locator("h2").filter({ hasText: name }) });
      await expect(header).toBeVisible();
      const connect = header.getByRole("button", { name: "Connect", exact: true });
      const edit = header.getByRole("link", { name: "Edit", exact: true });
      const copy = header.getByRole("button", { name: "Copy host link", exact: true });
      const close = header.getByRole("button", { name: "Close", exact: true });
      await expect(header.getByRole("button", { name: "Actions", exact: true })).toHaveCount(0);
      await expect(header.getByRole("link", { name: "Open in inventory", exact: true })).toHaveCount(0);
      await expect(header.getByRole("button", { name: "Assign contact", exact: true })).toHaveCount(0);
      await page.mouse.move(0, 0);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      const opacity = (control: typeof edit) => control.evaluate(element => Number(getComputedStyle(element).opacity));
      if (width === 320) {
        await expect.poll(() => opacity(edit)).toBe(1);
        await expect.poll(() => opacity(copy)).toBe(1);
      } else {
        await expect.poll(() => opacity(edit)).toBe(0);
        await expect.poll(() => opacity(copy)).toBe(0);
        await header.hover();
        await expect.poll(() => opacity(edit)).toBe(1);
        await expect.poll(() => opacity(copy)).toBe(1);
      }
      for (const control of [connect, edit, copy, close]) {
        await expect(control).toBeVisible();
        const box = (await control.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width + 1);
        if (width === 320) {
          expect(box.width).toBeGreaterThanOrEqual(44);
          expect(box.height).toBeGreaterThanOrEqual(44);
        }
      }
      if (view === "cards" && process.env.PIP820_PROOF_DIR) {
        await mkdir(process.env.PIP820_PROOF_DIR, { recursive: true });
        await page.screenshot({ path: `${process.env.PIP820_PROOF_DIR}/header-${width === 320 ? "touch" : "desktop"}.png`, animations: "disabled" });
      }
      await connect.focus();
      await page.keyboard.press("Enter");
      await expect(connect).toHaveAttribute("aria-expanded", "true");
      const optionsId = await connect.getAttribute("aria-controls");
      await expect(page.locator(`[id="${optionsId}"]`)).toBeVisible();
      await page.keyboard.press("Enter");
      await expect(connect).toHaveAttribute("aria-expanded", "false");
      await expect(edit).toHaveAttribute("href", /\/edit/);
      await copy.focus();
      await expect(copy).toBeFocused();
      await expect.poll(() => opacity(copy)).toBe(1);
      if (width === 320) {
        await page.keyboard.press("Escape");
      } else {
        await close.focus();
        await page.keyboard.press("Enter");
      }
      await expect(header).toBeHidden();
      await expect(opener).toBeFocused();
    });
    });
  }
}

test("tree group has no Connect action", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 900 });
  await page.goto("/connections?view=tree&lang=en");
  await page.getByRole("button", { name: /^Amsterdam Edge \d+$/ }).click();
  const header = page.locator("header").filter({ has: page.locator("h2").getByText("Amsterdam Edge", { exact: true }) });
  await expect(header).toBeVisible();
  await expect(header.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Copy host link", exact: true })).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Assign contact", exact: true })).toHaveCount(0);
  await expect(header.getByRole("button", { name: "Actions", exact: true })).toHaveCount(0);
});

for (const touch of [false, true]) {
test.describe(`Russian ${touch ? "touch" : "desktop"} inspector`, () => {
test.use({ hasTouch: touch, isMobile: touch });
test("Russian host actions are labelled and visible", async ({ page }) => {
  await page.setViewportSize({ width: touch ? 320 : 1440, height: 900 });
  await page.goto("/connections?lang=ru");
  expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(touch);
  await page.getByRole("button", { name: /web-prod-01/ }).first().click();
  const header = page.locator("header").filter({ has: page.locator("h2").getByText("web-prod-01", { exact: true }) });
  await expect(header.getByRole("button", { name: "Подключиться", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /^Контакты\s+0$/ })).toBeVisible();
  await page.mouse.move(0, 0);
  const proof = process.env.PIP820_PROOF_DIR;
  if (proof) {
    await mkdir(proof, { recursive: true });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => {
        document.documentElement.classList.remove("light", "dark");
        document.documentElement.classList.add(value);
      }, theme);
      await header.locator("xpath=ancestor::section[1]").screenshot({ path: `${proof}/russian-${touch ? "touch" : "desktop"}-${theme}.png`, animations: "disabled" });
    }
  }
  await header.hover();
  await expect(header.getByRole("link", { name: "Редактировать", exact: true })).toBeVisible();
  await expect(header.getByRole("button", { name: "Скопировать ссылку на хост", exact: true })).toBeVisible();
  await expect(header.getByRole("button", { name: "Действия", exact: true })).toHaveCount(0);
});
test("a stale primary field can be cleared before saving the address family change", async ({ page }) => {
  const host = touch ? "app-node-02" : "web-prod-01";
  await page.setViewportSize({ width: touch ? 320 : 1440, height: 900 });
  await page.goto("/connections?lang=en");
  if (touch) await page.getByRole("textbox", { name: "Name, address, serial number…" }).fill(host);
  await page.getByRole("button", { name: new RegExp(host) }).first().click();
  await expect(page.locator("header").getByRole("heading", { name: host, exact: true })).toBeVisible();
  const hostUrl = page.url();
  const address = touch ? "2001:db8::23/128" : "192.0.2.23/32";
  const replacement = touch ? "192.0.2.23/32" : "2001:db8::23/128";
  const fixture = await page.evaluate(async ({ vm, address }) => {
    const hostId = new URL(location.href).searchParams.get("host");
    const create = async (path: string, data: Record<string, unknown>) => {
      const r = await fetch(`/api/v1/inventory/${path}`, { method: "POST",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) });
      if (!r.ok) throw new Error(`Fixture ${path}: ${r.status}`);
      return (await r.json()).id as string;
    };
    const iface = await create(vm ? "vm-interfaces" : "interfaces", {
      name: "family-change", type: "virtual", [vm ? "virtual_machine_id" : "device_id"]: hostId,
    });
    const ipId = await create("ip-addresses", { address, status: "active",
      assigned_object: { object_type: vm ? "virtualization.vminterface" : "dcim.interface", object_id: iface } });
    const hostPath = `/api/v1/inventory/${vm ? "virtual_machines" : "devices"}/${hostId}`;
    const oldField = vm ? "primary_ip4_id" : "primary_ip6_id";
    // The previous API allowed the address to change family without moving the host reference.
    const seeded = await fetch(hostPath, { method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [oldField]: ipId }) });
    if (!seeded.ok || (await seeded.json())[oldField] !== ipId) throw new Error("Missing mismatched host reference");
    return { ipId, hostPath, oldField };
  }, { vm: touch, address });
  await page.getByRole("button", { name: touch ? /^VM Interfaces/ : /^Interfaces/ }).click();
  await page.getByRole("link", { name: "Edit interfaces" }).click();
  const ifaceRow = page.getByText("family-change", { exact: true }).locator("xpath=ancestor::li[1]");
  await ifaceRow.getByRole("button", { name: "Expand" }).click();
  const ipRow = ifaceRow.locator("li").filter({ has: page.getByRole("button", { name: /primary/i }) });
  await ipRow.getByRole("button", { name: "Expand" }).click();
  await ipRow.getByRole("textbox", { name: "Address", exact: true }).fill(replacement);
  const clear = ipRow.getByRole("button", { name: `Remove as primary IPv${touch ? 4 : 6}`, exact: true });
  await expect(clear).toHaveAttribute("aria-pressed", "true");
  await clear.click();
  const hint = "Save the address before making it primary";
  const button = ipRow.getByRole("button", { name: hint, exact: true });
  await expect(button).toBeDisabled();
  const trigger = button.locator("..");
  await expect(trigger).toHaveAttribute("tabindex", "0");
  if (touch) {
    await trigger.scrollIntoViewIfNeeded();
    const box = await trigger.boundingBox();
    if (!box) throw new Error("Missing touch target for the address hint");
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  } else {
    await trigger.focus();
  }
  await expect(page.getByRole("tooltip")).toHaveText(hint);
  await page.getByRole("button", { name: "Save Changes", exact: true }).click();
  await expect(page).toHaveURL(hostUrl);
  const saved = await page.evaluate(async ({ ipId, hostPath, oldField }) => {
    const ip = await (await fetch(`/api/v1/inventory/ip-addresses/${ipId}`)).json();
    const host = await (await fetch(hostPath)).json();
    return { address: ip.address, oldPrimary: host[oldField] };
  }, fixture);
  expect(saved).toEqual({ address: replacement, oldPrimary: null });
});
});
}

for (const host of ["web-prod-01", "app-node-02"] as const) {
  test(`host ${host} appends one comment field and returns focus`, async ({ page }) => {
    if (host === "app-node-02") await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/connections?view=tree&lang=en");
    await page.getByRole("button", { name: new RegExp(host) }).first().click();
    const comment = page.getByRole("group", { name: "Quick actions" }).getByRole("button", { name: "Comment" });
    const dialog = page.getByRole("dialog", { name: "Comment" });
    await comment.press("Enter");
    const append = dialog.getByRole("button", { name: "Append", exact: true });
    const addition = dialog.getByRole("textbox", { name: "Addition" });
    if (host === "app-node-02") {
      const tooLong = "x".repeat(4001);
      await addition.fill(tooLong);
      await append.click();
      await expect(dialog.getByText("Could not append to the comment. Your text is still in the form.")).toBeVisible();
      await expect(addition).toHaveValue(tooLong);
    }
    await addition.fill("First addition");
    const response = page.waitForResponse((value) => value.request().method() === "PATCH" &&
      new URL(value.url()).pathname.includes(host === "web-prod-01" ? "/inventory/devices/" : "/inventory/virtual_machines/"));
    await append.click();
    expect((await response).status()).toBe(200);
    await expect(dialog).toHaveCount(0);
    await expect(comment).toBeFocused();
    await comment.click();
    await expect(dialog.getByText("First addition", { exact: true })).toBeVisible();
    await dialog.getByRole("textbox", { name: "Addition" }).fill("Second addition");
    await append.click();
    await expect(dialog).toHaveCount(0);
    await comment.click();
    await expect(dialog.getByText(/^First addition\s+Second addition$/)).toBeVisible();
  });

  test(`host ${host} section editor links return to the host`, async ({ page }) => {
    await page.goto("/connections?lang=en");
    await page.getByRole("button", { name: new RegExp(host) }).first().click();
    const header = page.locator("header").filter({ has: page.locator("h2").getByText(host, { exact: true }) });
    await expect(header).toBeVisible();
    for (const [section, label, fragment] of [
      [host === "web-prod-01" ? "Interfaces" : "VM Interfaces", "Edit interfaces", "#interfaces"],
      ["Config context", "Edit local context", "#local-context"],
    ] as const) {
      await page.getByRole("button", { name: new RegExp(`^${section}`) }).click();
      const link = page.getByRole("link", { name: label, exact: true });
      await expect(link).toHaveAttribute("href", new RegExp(`${fragment}$`));
      await link.click();
      await expect(page).toHaveURL(new RegExp(`${fragment}$`));
      await expect(page.locator(fragment)).toBeVisible();
      await expect(page.locator(fragment)).toBeFocused();
      await expect(page.locator(fragment)).toBeInViewport();
      await page.getByRole("button", { name: "Back to connections" }).click();
      await expect(header).toBeVisible();
    }
    const contacts = page.getByRole("button", { name: /^Contacts/ });
    await expect(page.getByRole("link", { name: "Assign contact", exact: true })).toHaveCount(0);
    await contacts.click();
    const assign = page.getByRole("link", { name: "Assign contact", exact: true });
    await expect(assign).toBeVisible();
    await assign.click();
    await expect(page).toHaveURL(/Contact(%20|\\s)Assignments/);
    await expect(page.getByRole("heading", { name: "Create Contact Assignment" })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Contact", exact: true })).toBeVisible();
    await expect(page.getByRole("combobox", { name: "Assigned To", exact: true })).toContainText(host);
    await page.getByRole("combobox", { name: "Contact", exact: true }).click();
    await page.getByRole("option", { name: "Alice Operator", exact: true }).click();
    await page.getByRole("combobox", { name: "Contact Role", exact: true }).click();
    await page.getByRole("option", { name: "Primary", exact: true }).click();
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(header).toBeVisible();
    const updatedContacts = page.getByRole("button", { name: /^Contacts\s+1$/ });
    await expect(updatedContacts).toBeVisible();
    if (await updatedContacts.getAttribute("aria-expanded") !== "true") await updatedContacts.click();
    const roster = page.locator(`[id="${await updatedContacts.getAttribute("aria-controls")}"]`);
    await expect(roster.getByText("Alice Operator", { exact: true })).toBeVisible();
    const quickContact = page.getByRole("group", { name: "Quick actions" }).getByRole("link", { name: "Alice Operator" });
    await quickContact.click();
    await expect(page.getByRole("textbox", { name: "Phone", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Back to connections" }).click();
    await expect(header).toBeVisible();
    await expect(quickContact).toBeFocused();
  });
}

test("the device card inherits the instance layout, can override it, and can reset it without changing the VM card", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto("/connections?view=tree&lang=en");
  const device = page.getByRole("button", { name: /web-prod-01/ }).first();
  await expect(device).toBeVisible();
  const key = HOST_CARD_LAYOUT_KEYS.device;
  const instance = {
    sections: [{ id: "metrics", enabled: false }],
    actions: ["contacts", "comment"],
  };
  expect((await apiRequest(page, "PUT", `/api/v1/admin/settings/defaults/${key}`, { data: { value: instance } })).ok()).toBe(true);
  await device.click();
  const configure = page.getByRole("button", { name: "Configure card", exact: true });
  const metrics = page.getByRole("button", { name: "Selected metrics", exact: true });
  const dialog = page.getByRole("dialog", { name: "Configure card" });
  const switchMetric = dialog.getByRole("switch", { name: "Enable section Selected metrics" });
  await configure.press("Enter");
  await expect(switchMetric).not.toBeChecked();
  await switchMetric.click();
  await dialog.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(configure).toBeFocused();
  await expect(metrics).toBeVisible();
  expect((await (await apiRequest(page, "GET", `/api/v1/settings/effective/${key}`)).json())).toMatchObject({ source: "user" });
  await configure.click();
  await dialog.getByRole("tab", { name: "Quick actions" }).click();
  await expect(dialog.getByRole("switch", { name: "Enable action Comment" })).toBeVisible();
  await dialog.getByRole("button", { name: "Reset personal layout" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(metrics).toHaveCount(0);
  expect((await (await apiRequest(page, "GET", `/api/v1/settings/effective/${key}`)).json())).toMatchObject({ source: "instance" });
  const width = await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]);
  expect(width[1]!).toBeLessThanOrEqual(width[0]! + 1);
  await configure.locator("xpath=ancestor::header[1]").getByRole("button", { name: "Close", exact: true }).click();
  await page.getByRole("button", { name: /app-node-02/ }).first().click();
  await expect(metrics).toBeVisible();
  await page.getByRole("button", { name: "Placement and role", exact: true }).click();
  await captureLayoutThemes(page, process.env.PIP823_PROOF_DIR, "vm-card-320");
});

for (const language of ["en", "ru"] as const) {
  for (const host of ["web-prod-01", "app-node-02"] as const) {
    test(`demo ${language} ${host} context and contacts resolve`, async ({ page }) => {
      await page.goto(`/connections?lang=${language}`);
      await page.getByRole("button", { name: new RegExp(host) }).first().click();
      const contacts = page.getByRole("button", { name: language === "en" ? /^Contacts\s+0$/ : /^Контакты\s+0$/ });
      await expect(contacts).toBeVisible();
      await contacts.click();
      await expect(page.getByRole("link", { name: language === "en" ? "Assign contact" : "Назначить контакт", exact: true })).toBeVisible();
      if (language === "ru" && host === "web-prod-01" && process.env.PIP820_PROOF_DIR) {
        await mkdir(process.env.PIP820_PROOF_DIR, { recursive: true });
        const panel = page.locator("header").filter({ has: page.locator("h2").getByText(host, { exact: true }) }).locator("xpath=ancestor::section[1]");
        await panel.screenshot({ path: `${process.env.PIP820_PROOF_DIR}/russian-contacts-open.png`, animations: "disabled" });
      }
      await page.getByRole("button", { name: language === "en" ? /^Config context$/ : /^Контекст конфигурации$/ }).click();
      await expect(page.getByText(language === "en"
        ? "No config context applies to this entity yet."
        : "К этой сущности пока не применяется ни один контекст конфигурации.", { exact: true })).toBeVisible();
      if (host === "web-prod-01" && process.env.PIP820_PROOF_DIR) {
        await page.getByRole("button", { name: language === "en" ? /^Config context$/ : /^Контекст конфигурации$/ }).click();
        await contacts.click();
        await page.mouse.move(0, 0);
        const inspector = page.locator("header").filter({ has: page.locator("h2").getByText(host, { exact: true }) }).locator("xpath=ancestor::section[1]");
        await mkdir(process.env.PIP820_PROOF_DIR, { recursive: true });
        for (const theme of ["light", "dark"]) {
          await page.evaluate(value => {
            document.documentElement.classList.remove("light", "dark");
            document.documentElement.classList.add(value);
          }, theme);
          await inspector.screenshot({ path: `${process.env.PIP820_PROOF_DIR}/resolved-${language}-${theme}.png`, animations: "disabled" });
        }
      }
    });
  }
}

for (const host of ["web-prod-01", "app-node-02"] as const) {
  test(`demo ${host} saves a nested interface and keeps its primary IP`, async ({ page }) => {
    const vm = host === "app-node-02";
    if (vm) await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/connections?lang=en");
    if (vm) await page.getByRole("textbox", { name: "Name, address, serial number…" }).fill(host);
    await page.getByRole("button", { name: new RegExp(host) }).first().click();
    const header = page.locator("header").filter({ has: page.getByRole("heading", { name: host, exact: true }) });
    await expect(header).toBeVisible();
    const hostUrl = page.url();
    const objectId = new URL(hostUrl).searchParams.get("host");
    expect(objectId).toBeTruthy();
    const details = `/api/v1/inventory/${vm ? "virtual_machines" : "devices"}/${objectId}`;
    const primaryIp = () => page.evaluate(async path => {
      const response = await fetch(path);
      if (!response.ok) throw new Error(`Host read returned ${response.status}`);
      return (await response.json()).primary_ip as string | null;
    }, details);
    const before = await primaryIp();
    expect(before).toBeTruthy();
    const interfaces = page.getByRole("button", { name: vm ? /^VM Interfaces/ : /^Interfaces/ });
    await interfaces.click();
    await page.getByRole("link", { name: "Edit interfaces" }).click();
    const section = page.locator('[data-slot="form-section"]').filter({ has: page.locator("#interfaces") }).last();
    await expect(section.getByText("AP East · wlan0", { exact: true })).toHaveCount(0);
    await section.getByRole("button", { name: /^Add (VM )?interfaces$/i }).click();
    await section.getByRole("textbox", { name: "Name", exact: true }).fill("uplink-test");
    await page.getByRole("button", { name: "Save Changes", exact: true }).click();
    await expect(header).toBeVisible();
    await expect(page).toHaveURL(hostUrl);
    if (await interfaces.getAttribute("aria-expanded") !== "true") await interfaces.click();
    await expect(page.getByText("uplink-test", { exact: true })).toBeVisible();
    expect(await primaryIp()).toBe(before);
  });

  test(`demo ${host} local context saves and clears`, async ({ page }) => {
    await page.goto("/connections?lang=en");
    await page.getByRole("button", { name: new RegExp(host) }).first().click();
    const header = page.locator("header").filter({ has: page.locator("h2").getByText(host, { exact: true }) });
    const id = new URL(page.url()).searchParams.get("host");
    const invalidStatus = await page.evaluate(async ({ id, collection }) => (await fetch(`/api/v1/inventory/${collection}/${id}`, {
      method: "PATCH", headers: { "content-type": "application/json" }, body: "{",
    })).status, { id, collection: host === "web-prod-01" ? "devices" : "virtual_machines" });
    expect(invalidStatus).toBe(400);
    const context = page.getByRole("button", { name: /^Config context$/ });
    for (const [value, expected] of [
      ['{"demo_region":"north"}', "north"],
      ["", "No config context applies to this entity yet."],
    ] as const) {
      if (await context.getAttribute("aria-expanded") !== "true") await context.click();
      await page.getByRole("link", { name: "Edit local context", exact: true }).click();
      const editor = page.locator("#local-context");
      await expect(editor).toBeFocused();
      await editor.fill(value);
      await page.getByRole("button", { name: "Save Changes", exact: true }).click();
      await expect(header).toBeVisible();
      if (await context.getAttribute("aria-expanded") !== "true") await context.click();
      await expect(page.getByText(expected, { exact: false })).toBeVisible();
      await context.click();
    }
  });
}

test("read-only inventory opens host details instead of the editor", async ({ page }) => {
  await setHostFixture(page, { readOnly: true });
  for (const [name, collection] of [["web-prod-01", "Devices"], ["app-node-02", "Virtual Machines"]] as const) {
    await page.goto("/connections?lang=en");
    await page.getByRole("button", { name: new RegExp(name) }).first().click();
    const header = page.locator("header").filter({ has: page.getByRole("heading", { name, exact: true }) });
    const view = header.getByRole("link", { name: "Open in inventory", exact: true });
    await expect(header.getByRole("link", { name: "Edit", exact: true })).toHaveCount(0);
    await expect(header.getByRole("button", { name: "Connect", exact: true })).toHaveCount(0);
    await expect(header.getByRole("button", { name: "Copy host link" })).toHaveCount(1);
    await view.press("Enter");
    await expect(page).toHaveURL(url => decodeURIComponent(url.pathname).startsWith(`/inventory/resources/${collection}/`) && !url.pathname.endsWith("/edit"));
    await expect(page.getByRole("heading", { name, exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("link", { name: "Edit", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Back", exact: true }).press("Enter");
    await expect(header).toBeVisible();
  }
});

test("copy host link reopens the selected table host", async ({ page, context }) => {
  await page.goto("/connections?lang=en");
  await page.getByRole("group", { name: /Workspace view/i }).getByRole("button", { name: "Table", exact: true }).click();
  await page.getByRole("button", { name: /web-prod-01/ }).first().click();
  const header = page.locator("header").filter({ has: page.locator("h2").getByText("web-prod-01", { exact: true }) });
  await expect(header).toBeVisible();
  const selected = new URL(page.url());
  const id = selected.searchParams.get("host");
  expect(id).toBeTruthy();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: selected.origin });
  await header.getByRole("button", { name: "Copy host link", exact: true }).press("Enter");
  await expect(page.getByText("Host link copied", { exact: true })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  const expected = new URL("/connections", selected);
  expected.searchParams.set("host", id!);
  expect(copied === expected.href).toBe(true);
  await page.goto(copied);
  await expect(header).toBeVisible();
});
