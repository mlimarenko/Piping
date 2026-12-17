import type { Locator, Page } from "@playwright/test";
import { apiRequest, captureLayoutThemes, expect, test, expectManagementCanvas, expectRoutedPage } from "./fixtures";
import type { components } from "../../src/shared/api/schema.gen";

const hostActionSetting = "connections.playbook_actions.host_card";
const hostActionEffective = `/api/v1/settings/effective/${hostActionSetting}`;
const hostActionDefault = `/api/v1/admin/settings/defaults/${hostActionSetting}`;
const hostActionPersonal = `/api/v1/settings/user/${hostActionSetting}`;

async function expectMobileAction(action: Locator) {
  await expect(action).toBeInViewport({ ratio: 1 });
  expect(await action.evaluate(node => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
}

for (const width of [1440, 320]) {
  test(`reads native console first and returns to history at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/playbooks/runs?lang=ru");
    const row = page.getByRole("button", { name: /Демо-запуск/ });
    await expect(row).toBeVisible();
    const proof = process.env.PIP806_PROOF_DIR;
    await captureLayoutThemes(page, proof, `history-ru-${width}`);
    await row.press("Enter");
    const result = page.getByRole("region", { name: "Детали запуска", exact: true });
    const terminal = result.getByRole("region", { name: "Вывод Ansible", exact: true });
    await expect(result.getByRole("heading", { level: 2 })).toBeFocused();
    await expect(terminal.locator(".xterm-rows").getByText(/PLAY \[Synthetic check\]/)).toBeVisible();
    expect(await terminal.locator('[class*="xterm-fg-"]').count()).toBeGreaterThan(0);
    await expect(page.getByRole("table")).toHaveCount(0);
    await expect(result.getByText("Успешно", { exact: true })).toHaveCount(1);
    await expect(result.locator("header").getByText("Synthetic operator", { exact: true })).toBeVisible();
    await expect(result.getByText(/00000000-0000/)).toHaveCount(0);
    await expect(result.locator("code").filter({ hasText: /^[0-9a-f]{8}$/ })).toHaveCount(0);
    await expectManagementCanvas(page);
    await captureLayoutThemes(page, proof, `native-output-ru-${width}`);

    const search = result.getByRole("textbox", { name: "Поиск в выводе", exact: true });
    await search.fill("PLAY RECAP");
    await search.press("Enter");
    await expect(terminal.getByRole("status")).toHaveText("Совпадение выделено");
    await expect(terminal.locator(".xterm-selection > div:visible")).toBeInViewport();
    await captureLayoutThemes(page, proof, `native-match-ru-${width}`);
    const exportButton = result.getByRole("button", { name: "Экспорт", exact: true });
    const downloadAction = page.getByRole("menuitem", { name: "Скачать исходный вывод", exact: true });
    if (width === 320) {
      for (const control of [search, exportButton]) {
        expect(await control.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
      }
    }
    await exportButton.press("Enter");
    await expect(downloadAction).toBeVisible();
    if (width === 320) {
      // The popover zooms in over one frame; measure the settled target.
      await expect.poll(() => downloadAction.evaluate(element => element.getBoundingClientRect().height))
        .toBeGreaterThanOrEqual(44);
    }
    await captureLayoutThemes(page, proof, `native-export-ru-${width}`);
    await page.keyboard.press("Escape");
    await expect(exportButton).toBeFocused();
    await exportButton.press("Enter");
    const download = page.waitForEvent("download", { timeout: 5000 });
    await downloadAction.press("Enter");
    expect((await download).suggestedFilename()).toBe("run-output.bin");
    await expect(exportButton).toBeFocused();
    const events = result.getByRole("button", { name: "События запуска", exact: true });
    await events.press("Enter");
    await expect(result.getByRole("region", { name: "События запуска" })).toHaveText("Событий пока нет.");
    await captureLayoutThemes(page, proof, `native-events-ru-${width}`);
    await events.press("Enter");
    await result.getByRole("button", { name: "Сведения о запуске" }).press("Enter");
    await expect(result.getByRole("button", { name: "Копировать сведения" })).toBeVisible();
    await captureLayoutThemes(page, proof, `native-details-ru-${width}`);
    await result.getByRole("link", { name: "web-prod-01", exact: true }).press("Enter");
    const journal = result.getByRole("region", { name: "События запуска" });
    await expect(journal.getByText("Событий пока нет.")).toBeVisible();
    await expect(journal).toHaveAttribute("tabindex", "-1");
    await expect(journal.getByTestId("run-output-end-marker")).toHaveCount(0);
    await captureLayoutThemes(page, proof, `target-events-ru-${width}`);
    await result.getByRole("link", { name: "Журнал группы" }).press("Enter");
    await expect(terminal.locator(".xterm-rows").getByText(/PLAY RECAP/)).toBeVisible();
    await result.getByRole("button", { name: "К истории", exact: true }).press("Enter");
    await expect(row).toBeFocused();
    if (width === 320) {
      await page.setViewportSize({ width, height: 360 });
      await row.press("Enter");
      await expect(terminal.locator(".xterm-rows > div").filter({ hasText: /\S/ }).first()).toHaveText("SIMULATED DEMO OUTPUT");
    }
  });
}

test("keeps the schedule editor's cron meaning and actions at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  await page.goto("/playbooks/schedules?lang=ru");
  await page.getByRole("button", { name: /Действия:/ }).first().press("Enter");
  await page.getByRole("menuitem", { name: "Редактировать" }).press("Enter");
  const editor = page.getByTestId("entity-editor-page");
  await expect(editor).toBeVisible();
  const cron = editor.getByRole("textbox", { name: "Cron-выражение", exact: true });
  await expect(cron).toHaveValue("0 9 * * 1");
  await expect(cron).toHaveAccessibleDescription(/воскресенье.*09:00/i);
  await expect(cron).toBeInViewport({ ratio: 1 });
  const summary = editor.getByText("Владелец:", { exact: false }).first();
  await expect(summary).toHaveCount(1);
  expect(await cron.evaluate((field, owner) => Boolean(field.compareDocumentPosition(owner as Node) & Node.DOCUMENT_POSITION_FOLLOWING), await summary.elementHandle()))
    .toBe(true);
  for (const name of ["Сохранить", "Отмена"]) {
    const action = editor.getByRole("button", { name, exact: true });
    await expect(action).toBeInViewport({ ratio: 1 });
    expect(await action.evaluate(element => element.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  }
  await captureLayoutThemes(page, process.env.PIP885_PROOF_DIR, "schedule-editor-ru-320");
});

test("returns focus and the last event to view after jumping to the start of a long target log", async ({ page }) => {
  const group = "00000000-0000-4000-8000-000000000198";
  const run = "00000000-0000-4000-8000-000000000203";
  await page.setViewportSize({ width: 320, height: 700 });
  await page.addInitScript(({ group, run }) => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
      if (request.method !== "GET" || new URL(request.url).pathname !== `/api/v1/playbooks/runs/${run}/events`) return fetch(input, options);
      const items = Array.from({ length: 60 }, (_, i) => ({
        id: String(i), run_id: run, run_group_id: group, event_sequence: i + 1,
        event_kind: "stdout", event_type: "console_line", message: `Output ${i + 1}`, payload: {}, created_at: "2026-06-02T13:21:00Z",
      }));
      return Response.json({ items, total: items.length, limit: 500, offset: 0 });
    };
  }, { group, run });
  await page.goto(`/playbooks/runs?group=${group}&run=${run}&lang=en`);
  const events = page.getByRole("region", { name: "Run events", exact: true });
  await expect(events).toHaveAttribute("tabindex", "0");
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  await events.scrollIntoViewIfNeeded();
  await events.press("Home");
  await expect(events.getByText("Output 1", { exact: true })).toBeInViewport();
  const bottom = page.getByRole("button", { name: "Scroll to bottom" });
  await bottom.press("Enter");
  await expect(events).toBeFocused();
  await expect(bottom).toHaveCount(0);
  await expect(events.getByTestId("run-output-end-marker")).toBeInViewport({ ratio: 1 });
  await expect(events.getByText("Output 60")).toBeInViewport();
});

async function openConsoleOutput(page: Page, streaming = false) {
  const group = "00000000-0000-4000-8000-000000000780";
  await page.addInitScript(({ groupId, streaming }) => {
    const fetch = window.fetch.bind(window);
    const path = `/api/v1/playbooks/run-groups/${groupId}`;
    const fixture = { available: streaming ? 1 : 2, sent: 0 };
    Object.assign(window, { consolePages: fixture });
    window.fetch = async (input, options) => {
      const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
      const url = new URL(request.url);
      if (url.origin !== location.origin || request.method !== "GET") return fetch(input, options);
      if (url.pathname === path) {
        const detail = await (await fetch("/api/v1/playbooks/run-groups/00000000-0000-4000-8000-000000000198")).json() as components["schemas"]["PlaybookRunGroupDetail"];
        return Response.json({ ...detail, run_group: { ...detail.run_group, id: groupId }, runs: [] });
      }
      if (url.pathname !== `${path}/console`) return fetch(input, options);
      const chunks = [];
      while (fixture.sent < fixture.available) {
        const sequence = fixture.sent++;
        const output = Array.from({ length: 48 }, (_, i) => `TASK [Step ${48 * sequence + i + 1}]\r\n`).join("");
        chunks.push({ sequence, stream: "stdout", bytes: Array.from(new TextEncoder().encode(output)) });
      }
      return Response.json({ dispatch_id: "00000000-0000-4000-8000-000000000781", dispatch_attempt: 1,
        chunks, next_sequence: fixture.sent, complete: !streaming || fixture.sent === 3 });
    };
  }, { groupId: group, streaming });
  await page.goto(`/playbooks/runs?group=${group}&lang=en`);
}

test("follows incoming output after the initial fit and preserves an operator's pause", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await openConsoleOutput(page, true);
  const rows = page.locator(".xterm-rows > div");
  const advance = (available: number) => page.evaluate(count => {
    (window as Window & { consolePages?: { available: number } }).consolePages!.available = count;
  }, available);
  await expect(rows.last()).toHaveText("TASK [Step 48]");
  const thumbGap = () => page.locator(".xterm .scrollbar.vertical .slider")
    .evaluate(slider => slider.parentElement!.getBoundingClientRect().bottom - slider.getBoundingClientRect().bottom);
  await expect.poll(thumbGap).toBeLessThanOrEqual(1);
  const keyboard = page.locator(".xterm textarea");
  await keyboard.press("ArrowUp");
  await expect(rows.last()).toHaveText("TASK [Step 47]");
  await keyboard.press("Home");
  await expect(rows.first()).toHaveText("TASK [Step 1]");
  const resume = page.getByRole("button", { name: "Follow", exact: true });
  await expect(resume).toBeVisible();
  await advance(2);
  await page.waitForFunction(() => (window as Window & { consolePages?: { sent: number } }).consolePages?.sent === 2);
  await expect(rows.first()).toHaveText("TASK [Step 1]");
  await resume.press("Enter");
  await expect(rows.last()).toHaveText("TASK [Step 96]");
  await advance(3);
  await expect(rows.last()).toHaveText("TASK [Step 144]");
  await expect(page.getByRole("button", { name: "Pause follow" })).toHaveCount(0);
  await expect.poll(thumbGap).toBeLessThanOrEqual(1);
});

test("moves the rendered console rows with its scrollbar and releases keyboard focus", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 700 });
  await openConsoleOutput(page);
  const terminal = page.locator(".xterm");
  const rows = terminal.locator(".xterm-rows > div");
  const first = "TASK [Step 1]";
  const last = "TASK [Step 96]";
  await expect(rows.first()).toHaveText(first);
  await expect(terminal).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Run details", exact: true })).toBeInViewport({ ratio: 1 });
  await terminal.hover();
  const slider = terminal.locator(".scrollbar.vertical .slider");
  await terminal.locator(".xterm-screen").dispatchEvent("wheel", { deltaY: 6, cancelable: true });
  expect(await slider.evaluate(node => node instanceof HTMLElement && node.offsetTop)).toBe(0);
  await expect(rows.first()).toHaveText(first);
  await page.mouse.wheel(0, 240);
  await expect(rows.first()).not.toHaveText(first);
  const track = await terminal.locator(".scrollbar.vertical").boundingBox();
  const thumb = await slider.boundingBox();
  if (!track || !thumb) throw new Error("Missing console scrollbar");
  const x = thumb.x + thumb.width / 2;
  await page.mouse.move(x, thumb.y + thumb.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, track.y + track.height - 2, { steps: 4 });
  await page.mouse.up();
  await expect(rows.last()).toHaveText(last);
  await page.setViewportSize({ width: 1000, height: 620 });
  await expect(rows.first()).not.toHaveText(first);
  const exportButton = page.getByRole("button", { name: "Export", exact: true });
  await exportButton.press("Tab");
  await expect(terminal.locator("textarea")).toBeFocused();
  await page.keyboard.press("Home");
  await expect(rows.first()).toHaveText(first);
  await page.keyboard.press("ArrowDown");
  await expect(rows.first()).toHaveText("TASK [Step 2]");
  await page.keyboard.press("PageDown");
  await expect(rows.first()).not.toHaveText("TASK [Step 2]");
  await page.keyboard.press("End");
  await expect(rows.last()).toHaveText(last);
  await expect(rows.last()).toBeInViewport({ ratio: 1 });
  expect(await terminal.evaluate(node => node.parentElement?.scrollTop)).toBe(0);
  await page.keyboard.press("Shift+Tab");
  await expect(exportButton).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "Run events", exact: true })).toBeFocused();
  const search = page.getByRole("textbox", { name: "Search output", exact: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  const normalSize = await rows.first().evaluate(node => parseFloat(getComputedStyle(node).fontSize));
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  await expect(rows.first()).toHaveCSS("font-size", `${normalSize * 2}px`);
  await page.evaluate(() => { document.documentElement.style.removeProperty("font-size"); });
  await expect(rows.first()).toHaveCSS("font-size", `${normalSize}px`);
  await terminal.locator("textarea").press("Home");
  await expect(rows.first()).toHaveText(first);
  await search.fill("Step 51");
  await search.press("Enter");
  await expect(page.getByText("Match selected", { exact: true })).toHaveAttribute("role", "status");
  await expect(rows.getByText("TASK [Step 51]", { exact: true })).toBeInViewport();
  await expect(terminal.locator(".xterm-selection > div:visible")).toBeInViewport();
  await page.setViewportSize({ width: 1440, height: 730 });
  await expect(rows.first()).toHaveText("TASK [Step 51]");
  await expect(terminal.locator(".xterm-selection > div:visible")).toBeInViewport();
  await page.setViewportSize({ width: 320, height: 700 });
  await search.fill("missing");
  await search.press("Enter");
  await expect(page.getByText("No match", { exact: true })).toBeVisible();
  await search.fill("Step 51");
  await search.press("Enter");
  await expect(rows.getByText("TASK [Step 51]", { exact: true })).toBeInViewport();
  await expect(terminal.locator(".xterm-selection > div:visible")).toBeInViewport();
  await page.getByRole("button", { name: "Clear", exact: true }).press("Enter");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(terminal.locator(".xterm-selection > div")).toHaveCount(0);
});

for (const width of [1440, 320]) {
  test(`keeps a failed run compact until console output arrives at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    const group = "00000000-0000-4000-8000-000000000779";
    const groupPath = `/api/v1/playbooks/run-groups/${group}`;
    const writes = await observePlaybookPosts(page);
    await page.addInitScript(({ group, groupPath }) => {
      const original = window.fetch.bind(window);
      const draftGroupPath = "/api/v1/playbooks/run-groups/00000000-0000-4000-8000-000000000198";
      const dispatch = "00000000-0000-4000-8000-000000000778";
      const fixture = { refuse: false, refused: false };
      Object.assign(window, { consoleFixture: fixture });
      window.fetch = async (input, options) => {
        const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
        const url = new URL(request.url);
        if (url.origin !== location.origin || request.method !== "GET") return original(input, options);
        if (url.pathname === groupPath) {
          const basis = await original(draftGroupPath);
          if (!basis.ok) return basis;
          const detail = await basis.json() as components["schemas"]["PlaybookRunGroupDetail"];
          return Response.json({
            ...detail, runs: [],
            run_group: { ...detail.run_group, id: group, status: "failed", dispatch_id: dispatch,
              total_runs: 0, succeeded_runs: 0, failed_runs: 0 },
          });
        }
        if (url.pathname !== `${groupPath}/console`) return original(input, options);
        const base = { dispatch_id: dispatch, dispatch_attempt: 1 };
        if (!fixture.refuse) return Response.json({ ...base, chunks: [], next_sequence: 0, complete: false });
        if (!fixture.refused) {
          fixture.refused = true;
          return Response.json({ message: "Synthetic gateway failure" }, { status: 502 });
        }
        const bytes = Array.from(new TextEncoder().encode("\u001b[32mPLAY [Recovery check]\u001b[0m\nPLAY RECAP\n"));
        return Response.json({ ...base, chunks: [{ sequence: 0, stream: "stdout", bytes }], next_sequence: 1, complete: true });
      };
    }, { group, groupPath });
    await page.goto(`/playbooks/runs?group=${group}&lang=ru`);
    const result = page.getByRole("region", { name: "Детали запуска", exact: true });
    const consoleView = result.getByRole("region", { name: "Вывод Ansible", exact: true });
    const repeat = result.getByRole("button", { name: "Подготовить повтор", exact: true });
    const search = consoleView.getByRole("textbox", { name: "Поиск в выводе", exact: true });
    const exportButton = consoleView.getByRole("button", { name: "Экспорт", exact: true });
    await expect(consoleView.getByText("Вывод запуска ещё не получен.", { exact: true })).toBeVisible();
    await expect(search).toHaveCount(0);
    await expect(exportButton).toHaveCount(0);
    await expect(consoleView.locator(".xterm")).toBeHidden();
    await page.evaluate(() => {
      const fixture = (window as Window & { consoleFixture?: { refuse: boolean } }).consoleFixture;
      if (!fixture) throw new Error("Missing console fixture");
      fixture.refuse = true;
    });
    await expect(consoleView.getByRole("alert")).toHaveText("Не удалось загрузить вывод.");
    await expect(consoleView.locator(".xterm")).toBeHidden();
    await expect(search).toHaveCount(0);
    await expect(exportButton).toHaveCount(0);

    await result.getByRole("button", { name: "К истории", exact: true }).press("Tab");
    await expect(repeat).toBeFocused();
    const focusStyle = () => repeat.evaluate(el => {
      const style = getComputedStyle(el);
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 1;
      const context = canvas.getContext("2d", { willReadFrequently: true })!;
      const luminance = (color: string) => {
        context.clearRect(0, 0, 1, 1);
        context.fillStyle = color;
        context.fillRect(0, 0, 1, 1);
        const [r = 0, g = 0, b = 0, alpha = 0] = context.getImageData(0, 0, 1, 1).data;
        const linear = (part: number) => part / 255 <= 0.04045 ? part / 255 / 12.92 : ((part / 255 + 0.055) / 1.055) ** 2.4;
        if (alpha !== 255) throw new Error("Focus contrast needs an opaque sample");
        return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
      };
      const fill = luminance(style.backgroundColor);
      const edge = luminance(style.outlineColor);
      return { visible: el.matches(":focus-visible"), width: style.outlineWidth, offset: style.outlineOffset, shadow: style.boxShadow,
        contrast: (Math.max(fill, edge) + 0.05) / (Math.min(fill, edge) + 0.05) };
    });
    for (const theme of ["light", "dark"]) {
      await page.evaluate(value => {
        document.documentElement.classList.remove("light", "dark");
        document.documentElement.classList.add(value);
      }, theme);
      const focus = await focusStyle();
      expect(focus).toMatchObject({ visible: true, width: "1px", offset: "-1px", shadow: "none" });
      expect(focus.contrast).toBeGreaterThanOrEqual(3);
    }
    if (width === 320) await expectMobileAction(repeat);
    else {
      const gap = await result.evaluate(el => {
        const header = el.querySelector("header")!;
        const heading = header.querySelector("h2")!;
        const action = header.querySelector('button[aria-haspopup="dialog"]')!;
        return action.getBoundingClientRect().left - heading.getBoundingClientRect().right;
      });
      expect(gap).toBeLessThan(200);
    }
    await captureLayoutThemes(page, process.env.PIP837_PROOF_DIR, `run-console-error-ru-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

    await page.keyboard.press("Tab");
    const reload = consoleView.getByRole("button", { name: "Загрузить снова", exact: true });
    await expect(reload).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(repeat).toBeFocused();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await expect(search).toBeVisible();
    await expect(search).toBeFocused();
    await expect(consoleView.locator(".xterm-rows").getByText("PLAY [Recovery check]", { exact: true })).toBeVisible();
    await expect(exportButton).toBeEnabled();
    await expect(consoleView.getByRole("alert")).toHaveCount(0);
    expect(await writes()).toEqual([]);
    await captureLayoutThemes(page, process.env.PIP837_PROOF_DIR, `run-console-recovered-ru-${width}`);
  });
}

for (const scenario of [
  { lang: "en", width: 1440, title: "Playbook actions on host cards", show: "Show", hide: "Hide", inherit: "Inherit",
    userMenu: "User menu", personal: "Personal settings", navigation: "Settings sections", connections: "Connections", save: "Save",
    systemHide: "Effective now: Hide (instance setting)", personalShow: "Effective now: Show (personal setting)" },
  { lang: "ru", width: 320, title: "Действия плейбуков на карточке хоста", show: "Показывать", hide: "Скрывать", inherit: "Унаследовать",
    userMenu: "Меню пользователя", personal: "Личные настройки", navigation: "Разделы настроек", connections: "Подключения", save: "Сохранить",
    systemHide: "Сейчас: Скрывать (настройка инстанса)", personalShow: "Сейчас: Показывать (личная настройка)" },
] as const) {
  test(`host action visibility inherits and resets through shared settings: ${scenario.lang}`, async ({ page }) => {
    await page.setViewportSize({ width: scenario.width, height: 900 });
    await page.goto(`/administration/settings?category=connections&setting=${hostActionSetting}&lang=${scenario.lang}`);
    await expectRoutedPage(page);
    const control = page.getByRole("combobox", { name: scenario.title });
    const choose = async (label: string) => {
      await control.press("Enter");
      await page.getByRole("option", { name: label, exact: true }).click();
      await page.getByRole("button", { name: scenario.save, exact: true }).click();
    };
    const evidence = process.env.PIP803_PROOF_DIR;
    await expect(control).toBeFocused();
    await expect(control).toHaveText(scenario.show);
    await captureLayoutThemes(page, evidence, `host-action-default-${scenario.lang}-${scenario.width}`);
    await choose(scenario.hide);
    await expect.poll(async () => (await apiRequest(page, "GET", hostActionEffective)).json()).toMatchObject({ source: "instance", value: "hide" });

    await page.getByRole("button", { name: scenario.userMenu, exact: true }).press("ArrowDown");
    await page.getByRole("menuitem", { name: scenario.personal, exact: true }).press("Enter");
    await expect(page).toHaveURL(/\/user\/settings(?:\?|$)/);
    await page.getByRole("navigation", { name: scenario.navigation }).getByRole("link", { name: scenario.connections, exact: true }).press("Enter");
    await expect(control).toHaveText(scenario.inherit);
    await expect(page.getByText(scenario.systemHide, { exact: true })).toBeVisible();
    await choose(scenario.show);
    await expect(page.getByText(scenario.personalShow, { exact: true })).toBeVisible();
    await expect.poll(async () => (await apiRequest(page, "GET", hostActionEffective)).json()).toMatchObject({ source: "user", value: "show", instance_value: "hide" });
    await control.scrollIntoViewIfNeeded();
    await expect(control).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureLayoutThemes(page, evidence, `host-action-personal-${scenario.lang}-${scenario.width}`);

    const reset = page.waitForResponse(response => new URL(response.url()).pathname === hostActionPersonal && response.request().method() === "DELETE");
    await choose(scenario.inherit);
    expect((await reset).status()).toBe(204);
    await expect(page.getByText(scenario.systemHide, { exact: true })).toBeVisible();
  });
}

test("host action visibility only shows available playbooks in the inspector", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/connections?lang=en");
  await expectRoutedPage(page);
  const created = await apiRequest(page, "POST", "/api/v1/playbooks/assignments", {
    data: { scope_kind: "global", job_template_id: "00000000-0000-4000-8000-000000000220",
      target_set_id: "00000000-0000-4000-8000-000000000201", name: "Synthetic host action" },
  });
  expect(created.status()).toBe(201);
  expect((await apiRequest(page, "PUT", hostActionDefault, { data: { value: "hide" } })).ok()).toBe(true);
  await page.getByRole("button", { name: "Cards", exact: true }).click();
  const hostCard = page.getByRole("button", { name: "Select target web-prod-01", exact: true });
  const inspector = page.getByRole("complementary", { name: "web-prod-01", exact: true });
  const playbooks = inspector.getByRole("button", { name: "Playbooks", exact: true });
  const [hidden] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === hostActionEffective && response.request().method() === "GET"),
    hostCard.press("Enter"),
  ]);
  expect(hidden.status()).toBe(200);
  await expect(inspector).toBeVisible();
  await expect(playbooks).toHaveCount(0);
  const close = inspector.getByRole("button", { name: "Close", exact: true });
  await close.click();
  await page.getByRole("button", { name: "Tree", exact: true }).click();
  await page.getByRole("button", { name: /\bweb-prod-01\b/ }).press("Enter");
  await expect(playbooks).toBeVisible();
  await close.click();
  await page.getByRole("button", { name: "Cards", exact: true }).click();
  expect((await apiRequest(page, "PUT", hostActionPersonal, { data: { value: "show" } })).ok()).toBe(true);
  await hostCard.press("Enter");
  await playbooks.press("Enter");
  const action = inspector.getByRole("button", { name: "Synthetic host action", exact: true });
  await expect(action).toBeVisible();
  await captureLayoutThemes(page, process.env.PIP803_PROOF_DIR, "host-action-inspector-en-1440");

  const id = (await created.json() as { id: string }).id;
  expect((await apiRequest(page, "PATCH", `/api/v1/playbooks/assignments/${id}`, { data: { executable: false } })).ok()).toBe(true);
  await playbooks.press("Enter");
  await playbooks.press("Enter");
  await expect(action).toHaveCount(0);
  await expect(inspector.getByText("No playbook actions available for this host.", { exact: true })).toBeVisible();
});

for (const scenario of [
  { lang: "en", width: 1440, height: 900, own: "Custom", builtInSearch: "Search by name or purpose", ownSearch: "Search by name",
    noMatches: "No playbooks match this search", needsSetup: "Needs setup", prepare: "Prepare launch", launch: "Launch", back: "Back",
     edit: "Project files", gitSource: "Git source", sync: "Open project to sync", history: "Run history", cancel: "Cancel",
    revisionChanged: "The revision changed. Review the card before preparing the launch again." },
  { lang: "ru", width: 320, height: 650, own: "Свои", builtInSearch: "Поиск по названию или назначению", ownSearch: "Поиск по названию",
    noMatches: "По запросу ничего не найдено", needsSetup: "Нужно настроить", prepare: "Подготовить запуск", launch: "Запустить", back: "Назад",
     edit: "Файлы проекта", gitSource: "Исходники Git", sync: "Открыть проект для синхронизации", history: "История запусков", cancel: "Отмена",
    revisionChanged: "Ревизия изменилась. Проверьте карточку и заново откройте подготовку." },
] as const) {
  test(`catalog flow: ${scenario.lang} at ${scenario.width}px`, async ({ page }) => {
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    const mutations: string[] = [];
    const revisionReads: Array<string | null> = [];
    page.on("request", request => {
      const { pathname, searchParams } = new URL(request.url());
      if (pathname.startsWith("/api/v1/playbooks/") && request.method() !== "GET") mutations.push(pathname);
      if (pathname.startsWith("/api/v1/playbooks/job-templates/") && pathname.endsWith("/vars-schema")) {
        revisionReads.push(searchParams.get("expected_revision_id"));
      }
    });
    await page.goto(`/playbooks/catalog?lang=${scenario.lang}`);
    await expectRoutedPage(page);
    const builtInSearch = page.getByRole("textbox", { name: scenario.builtInSearch, exact: true });
    await builtInSearch.fill("no such playbook");
    await expect(page.getByText(scenario.noMatches)).toBeVisible();
    const clear = page.getByRole("tabpanel").getByRole("button", { name: /Clear playbook search|Очистить поиск плейбуков/ });
    await clear.press("Enter");
    await expect(builtInSearch).toBeFocused();
    await expect(builtInSearch).toHaveValue("");
    await builtInSearch.fill("certificate");
    const example = page.getByRole("button", { name: /Synthetic certificate inspection/ });
    await expect(example).toBeVisible();
    await expectManagementCanvas(page);
    const proof = process.env.PIP798_PROOF_DIR;
    await captureLayoutThemes(page, proof, `catalog-${scenario.lang}-${scenario.width}`);

    await example.press("Enter");
    const exampleDetails = page.getByRole("region", { name: "Synthetic certificate inspection", exact: true });
    await expect(exampleDetails.getByRole("heading", { name: "Synthetic certificate inspection" })).toBeFocused();
    await expect(exampleDetails.getByText(scenario.needsSetup, { exact: true })).toBeVisible();
    await expect(exampleDetails.getByRole("button", { name: scenario.prepare })).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.goBack();
    await expect(exampleDetails).toBeHidden();
    await expect(example).toBeFocused();
    await expect(builtInSearch).toHaveValue("certificate");

    await page.getByRole("tab", { name: scenario.own, exact: true }).click();
    const ownSearch = page.getByRole("textbox", { name: scenario.ownSearch, exact: true });
    await ownSearch.fill("certificate");
    const configured = page.getByRole("button", { name: /Synthetic certificate check/ });
    await configured.press("Enter");
    const details = page.getByRole("region", { name: "Synthetic certificate check", exact: true });
    const prepare = details.getByRole("button", { name: scenario.prepare, exact: true });
    const dialog = page.getByRole("dialog");
    await prepare.press("Enter");
    await expect(dialog.getByRole("heading", { name: scenario.prepare })).toBeFocused();
    await expect(dialog.getByText("Synthetic certificate check", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("textbox", { name: /Message/ })).toHaveValue("Hello");
    const launch = dialog.getByRole("button", { name: scenario.launch, exact: true });
    await expect(launch).toBeEnabled();
    expect(mutations).toEqual([]);
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await captureLayoutThemes(page, proof, `preparation-${scenario.lang}-${scenario.width}`);
    if (scenario.width === 320) {
      await expectMobileAction(launch);
      const titleBox = await dialog.getByRole("heading", { name: scenario.prepare }).boundingBox();
      const closeBox = await dialog.getByRole("button", { name: "Закрыть", exact: true }).boundingBox();
      expect(titleBox!.x + titleBox!.width).toBeLessThan(closeBox!.x);
      const body = dialog.getByRole("region", { name: "Сведения о запуске" });
      await page.keyboard.press("Tab");
      await expect(body).toBeFocused();
      await page.keyboard.press("End");
      await expect.poll(() => body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await expectMobileAction(launch);
      await expect(dialog.getByRole("heading", { name: scenario.prepare })).toBeInViewport({ ratio: 1 });
      await captureLayoutThemes(page, proof, "preparation-bottom-ru-320");
    }

    await dialog.getByRole("button", { name: scenario.cancel, exact: true }).click();
    await expect(prepare).toBeFocused();
    await details.getByRole("link", { name: scenario.edit }).click();
    await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/files\?/);
    await expect(page.getByRole("heading", { name: "Synthetic demo project" })).toBeVisible();
    await page.getByRole("button", { name: scenario.back, exact: true }).click();
    await expect(details.getByRole("heading", { name: "Synthetic certificate check" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(configured).toBeFocused();
    await expect(ownSearch).toHaveValue("certificate");

    await ownSearch.fill("git");
    await page.getByRole("button", { name: /Synthetic Git check/ }).press("Enter");
    const gitDetails = page.getByRole("region", { name: "Synthetic Git check", exact: true });
    await gitDetails.getByRole("link", { name: scenario.gitSource }).click();
    await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/source\?/);
    await expect(page.getByRole("main").getByText("https://git.example.test/ops.git · main", { exact: true })).toBeVisible();
    await page.goBack();
    await expect(gitDetails).toBeVisible();
    await gitDetails.getByRole("button", { name: scenario.prepare, exact: true }).click();
    await dialog.getByRole("link", { name: scenario.sync, exact: true }).click();
    await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/source\?returnTo=/);
    await page.getByRole("button", { name: scenario.back, exact: true }).click();
    await expect(dialog.getByRole("heading", { name: scenario.prepare })).toBeVisible();
    await expect(dialog.getByText("Synthetic Git check", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: scenario.cancel, exact: true }).click();
    await gitDetails.getByRole("link", { name: scenario.history }).click();
    await expect(page).toHaveURL(/\/playbooks\/runs\?template=[0-9a-f-]+$/);
    await expectRoutedPage(page);
    await page.goBack();
    await expect(gitDetails).toBeVisible();
    expect(mutations).toEqual([]);

    await gitDetails.getByRole("button", { name: scenario.prepare, exact: true }).click();
    const revisionBefore = new URL(page.url()).searchParams.get("prepare");
    expect(revisionBefore).toMatch(/^[0-9a-f-]{36}$/);
    await dialog.getByRole("link", { name: scenario.sync, exact: true }).click();
    const projectPath = new URL(page.url()).pathname.replace(/\/source$/, "");
    const syncPath = `/api/v1${projectPath}/sync`;
    const beforeBack = revisionReads.length;
    expect(revisionReads.at(-1)).toBe(revisionBefore);
    const environmentsResponse = await apiRequest(page, "GET", "/api/v1/playbooks/execution-environments");
    expect(environmentsResponse.ok()).toBe(true);
    const environments = await environmentsResponse.json() as { items: Array<{ id: string }> };
    const moved = await apiRequest(page, "POST", syncPath, { data: {
      base_revision_id: revisionBefore,
      execution_environment_id: environments.items[0]!.id,
    } });
    expect(moved.status()).toBe(201); // MSW moves the demo revision without contacting Git.
    const { revision_id: revisionAfter } = await moved.json() as { revision_id: string };
    expect(revisionAfter).not.toBe(revisionBefore);

    await page.getByRole("button", { name: scenario.back, exact: true }).click();
    await expect(gitDetails.getByRole("alert")).toHaveText(scenario.revisionChanged);
    await expect(dialog).toHaveCount(0);
    await expect(gitDetails.getByRole("button", { name: scenario.prepare, exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("prepare")).toBe(revisionBefore);
    expect(revisionReads).toHaveLength(beforeBack);
    await page.keyboard.press("Escape");
    await expect(ownSearch).toHaveValue("git");
    expect(mutations).toEqual([syncPath]);
  });
}

test("keeps a disabled job in the catalog without a modal or a launch action", async ({ page }) => {
  const name = "Synthetic certificate check";
  const search = page.getByRole("textbox", { name: "Поиск по названию", exact: true });
  const heading = page.getByRole("heading", { name, exact: true });
  const details = page.getByRole("region", { name, exact: true });
  const back = details.getByRole("button", { name: "К каталогу", exact: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/playbooks/catalog?source=own&lang=ru");
  await expect(search).toBeVisible();
  const job = "/api/v1/playbooks/job-templates/00000000-0000-4000-8000-000000000197";
  expect((await apiRequest(page, "PATCH", job, { data: { enabled: false } })).ok()).toBe(true);
  await search.fill(name);
  const row = page.getByRole("button", { name: new RegExp(name) });
  await expect(row).toContainText("Выключен");

  await row.press("Enter");
  await expect(heading).toBeFocused();
  await expect(search).toBeVisible();
  await expect(details.getByText("Выключен", { exact: true })).toHaveCount(1);
  await expect(details.getByRole("button", { name: "Подготовить запуск", exact: true })).toHaveCount(0);
  await expect(details.getByRole("link", { name: "Настроить задание", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Следующая страница/ })).toHaveCount(0);
  const proof = process.env.PIP798_PROOF_DIR;
  await captureLayoutThemes(page, proof, "catalog-disabled-ru-1440");

  const enlarged = await page.addStyleTag({ content: "html { font-size: 200% !important }" });
  await expect(search).toBeHidden();
  await expect(back).toBeVisible();
  await expect(heading).toBeInViewport();
  await enlarged.evaluate(el => el.parentNode?.removeChild(el));
  await expect(search).toBeVisible();

  await page.setViewportSize({ width: 320, height: 650 });
  await expect(search).toBeHidden();
  await expect(heading).toBeVisible();
  await expect(back).toBeVisible();
  await expectManagementCanvas(page);
  await captureLayoutThemes(page, proof, "catalog-disabled-ru-320");
  await back.press("Enter");
  await expect(row).toBeFocused();
  await expect(search).toHaveValue(name);
  await expect(details).toBeHidden();
});

for (const width of [1440, 320]) {
  test(`returns the job editor to the existing catalog card at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    const name = "Synthetic certificate check";
    await page.goto("/playbooks/catalog?source=own&lang=ru");
    const search = page.getByRole("textbox", { name: "Поиск по названию", exact: true });
    await expect(search).toBeVisible();
    await search.fill(name);
    const row = page.getByRole("button", { name: new RegExp(name) });
    const heading = page.getByRole("heading", { name, exact: true });
    const details = page.getByRole("region", { name, exact: true });
    await row.press("Enter");
    await expect(heading).toBeFocused();
    const proof = process.env.PIP853_PROOF_DIR;
    await captureLayoutThemes(page, proof, `catalog-card-ru-${width}`);

    await details.getByRole("link", { name: "Настроить задание", exact: true }).press("Enter");
    const editorBack = page.getByRole("button", { name: "Назад", exact: true });
    await expect(editorBack).toBeVisible();
    await captureLayoutThemes(page, proof, `job-editor-ru-${width}`);

    // The editor Back pops to the card entry already in history.
    await editorBack.press("Enter");
    await expect(heading).toBeFocused();
    await expect(details).toBeVisible();
    expect(new URL(page.url()).searchParams.get("item")).not.toBeNull();
    expect(new URL(page.url()).searchParams.get("search")).toBe(name);

    // The browser Back now reaches the list instead of reopening the editor.
    await page.goBack();
    await expect(page).not.toHaveURL(/\/playbooks\/jobs\//);
    await expect(row).toBeFocused();
    await expect(details).toBeHidden();
    await expect(search).toHaveValue(name);
    await expectManagementCanvas(page);
    await captureLayoutThemes(page, proof, `catalog-return-ru-${width}`);
  });

  test(`returns card files, Git source and create to the catalog at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    const proof = process.env.PIP853_PROOF_DIR;
    const openCard = async (name: string) => {
      const search = page.getByRole("textbox", { name: "Поиск по названию", exact: true });
      await search.fill(name);
      const row = page.getByRole("button", { name: new RegExp(name) });
      const heading = page.getByRole("heading", { name, exact: true });
      const details = page.getByRole("region", { name, exact: true });
      await row.press("Enter");
      await expect(heading).toBeFocused();
      return { row, heading, details };
    };

    // Editable project files.
    await page.goto("/playbooks/catalog?source=own&lang=ru");
    let card = await openCard("Synthetic certificate check");
    await card.details.getByRole("link", { name: "Файлы проекта", exact: true }).press("Enter");
    const filesBack = page.getByRole("button", { name: "Назад", exact: true });
    await expect(filesBack).toBeVisible();
    await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/files/);
    await captureLayoutThemes(page, proof, `files-editor-ru-${width}`);
    await filesBack.press("Enter");
    await expect(card.heading).toBeFocused();
    await expect(page).toHaveURL(/item=/);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/playbooks\/projects\//);
    await expect(card.row).toBeFocused();

    // Git source.
    card = await openCard("Synthetic Git check");
    await card.details.getByRole("link", { name: "Исходники Git", exact: true }).press("Enter");
    const gitBack = page.getByRole("button", { name: "Назад", exact: true });
    await expect(gitBack).toBeVisible();
    await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/source/);
    await captureLayoutThemes(page, proof, `git-editor-ru-${width}`);
    await gitBack.press("Enter");
    await expect(card.heading).toBeFocused();
    await page.goBack();
    await expect(page).not.toHaveURL(/\/playbooks\/projects\//);

    // Create from the catalog list.
    await page.goto("/playbooks/catalog?source=own&lang=ru");
    await page.getByRole("button", { name: "Создать", exact: true }).click();
    await page.getByRole("menuitem", { name: "Создать в портале", exact: true }).click();
    const createBack = page.getByRole("button", { name: "Назад", exact: true });
    await expect(createBack).toBeVisible();
    await expect(page).toHaveURL(/\/playbooks\/projects\/new/);
    await captureLayoutThemes(page, proof, `create-editor-ru-${width}`);
    await createBack.press("Enter");
    await expect(page).not.toHaveURL(/\/playbooks\/projects\//);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/playbooks\/projects\/new/);

    // A direct entry replaces the editor, so browser Back never reopens it.
    const returnTo = encodeURIComponent("/playbooks/catalog?source=own&lang=ru");
    for (const [path, form] of [
      ["/playbooks/projects/00000000-0000-4000-8000-000000000196/files?lang=ru", /\/playbooks\/projects\/[^/]+\/files/],
      ["/playbooks/projects/new?source=editable&lang=ru", /\/playbooks\/projects\/new/],
    ] as const) {
      await page.goto(`${path}${path.includes("?") ? "&" : "?"}returnTo=${returnTo}`);
      await page.getByRole("button", { name: "Назад", exact: true }).press("Enter");
      await expect(page).toHaveURL(/\/playbooks\/catalog\?source=own&lang=ru/);
      await page.goBack();
      await expect(page).not.toHaveURL(form);
    }
  });

  test(`keeps one project workspace entry and one current section at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    const proof = process.env.PIP853_PROOF_DIR;
    await page.goto("/playbooks/catalog?source=own&lang=ru");
    const search = page.getByRole("textbox", { name: "Поиск по названию", exact: true });
    await search.fill("Synthetic managed check");
    const row = page.getByRole("button", { name: /Synthetic managed check/ });
    const heading = page.getByRole("heading", { name: "Synthetic managed check", exact: true });
    await row.press("Enter");
    await expect(heading).toBeFocused();
    await page.getByRole("region", { name: "Synthetic managed check", exact: true })
      .getByRole("link", { name: "Файлы проекта", exact: true }).press("Enter");
    const sections = page.locator('nav[aria-label="Проекты"]');
    await expect(sections.locator('[aria-current="page"]')).toHaveText("Файлы");
    await sections.getByRole("link", { name: "Настройки", exact: true }).click();
    await expect(sections.locator('[aria-current="page"]')).toHaveText("Настройки");
    await sections.getByRole("link", { name: "Файлы", exact: true }).click();
    await expect(sections.locator('[aria-current="page"]')).toHaveText("Файлы");
    await captureLayoutThemes(page, proof, `project-files-ru-${width}`);

    // One workspace entry: Back returns to the card, browser Back to the list.
    await page.getByRole("button", { name: "Назад", exact: true }).press("Enter");
    await expect(heading).toBeFocused();
    await expect(page).toHaveURL(/item=/);
    await page.goBack();
    await expect(page).not.toHaveURL(/\/playbooks\/projects\/[^/]+\/settings/);
    await expect(row).toBeFocused();
    await expect(search).toHaveValue("Synthetic managed check");

    // A direct project address without a section suffix shows files as current.
    const previousUrl = page.url();
    await page.goto("/playbooks/projects/00000000-0000-4000-8000-000000000196?lang=ru");
    const directSections = page.locator('nav[aria-label="Проекты"]');
    await expect(directSections.locator('[aria-current="page"]')).toHaveCount(1);
    await expect(directSections.locator('[aria-current="page"]')).toHaveText("Файлы");
    const strip = page.locator('[data-slot="tab-strip"]');
    if (width === 320) {
      await expect(strip).toHaveAttribute("data-paged", "true");
      await directSections.getByRole("link", { name: "Файлы", exact: true }).focus();
      await expect(strip.getByRole("button", { name: "Прокрутить вкладки влево" })).toBeDisabled();
      await directSections.getByRole("link", { name: "Настройки", exact: true }).focus();
      await expect(strip.getByRole("button", { name: "Прокрутить вкладки вправо" })).toBeDisabled();
    } else {
      await expect(strip).not.toHaveAttribute("data-paged", "true");
    }
    await captureLayoutThemes(page, proof, `project-direct-ru-${width}`);
    if (width === 320) {
      await strip.getByRole("button", { name: "Прокрутить вкладки влево" }).focus();
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(directSections.getByRole("link", { name: "Файлы", exact: true })).toBeFocused();
    }
    await directSections.getByRole("link", { name: "Настройки", exact: true }).press("Enter");
    await expect(directSections.locator('[aria-current="page"]')).toHaveText("Настройки");
    await directSections.getByRole("link", { name: "Файлы", exact: true }).press("Enter");
    await expect(directSections.locator('[aria-current="page"]')).toHaveText("Файлы");
    await page.getByRole("button", { name: "Назад", exact: true }).press("Enter");
    await expect(page).toHaveURL(/\/playbooks\/projects$/);
    await page.goBack();
    await expect(page).toHaveURL(previousUrl);
  });

  test(`returns job and schedule editors from target sets to the original entry at ${width}px`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width, height: width === 320 ? 650 : 900 });
    const proof = process.env.PIP853_PROOF_DIR;
    const openManagedCard = async () => {
      await page.goto("/playbooks/catalog?source=own&lang=ru");
      await page.getByRole("textbox", { name: "Поиск по названию", exact: true }).fill("Synthetic managed check");
      await page.getByRole("button", { name: /Synthetic managed check/ }).press("Enter");
      const heading = page.getByRole("heading", { name: "Synthetic managed check", exact: true });
      await expect(heading).toBeFocused();
      return { heading, details: page.getByRole("region", { name: "Synthetic managed check", exact: true }) };
    };
    const createFromList = async (label: string) => {
      await page.getByRole("button", { name: "Наборы целей", exact: true }).click();
      await page.getByRole("banner").getByRole("button", { name: "Создать", exact: true }).click();
      const editor = page.getByTestId("entity-editor-page");
      const name = `Новый набор: ${label}`;
      await editor.getByRole("textbox", { name: "Имя", exact: true }).fill(name);
      await editor.getByRole("radio", { name: "Статический" }).click();
      await editor.getByRole("button", { name: /app-node-02 Linux/ }).click();
      await editor.getByRole("button", { name: "Создать", exact: true }).click();
      const selected = page.getByRole("combobox", { name: label, exact: true });
      await expect(selected).toContainText(name);
      await expect(selected).toContainText("Статический · 1 хост");
      await expect(selected).toBeFocused();
      await expect(selected).toBeInViewport({ ratio: 1 });
      await captureLayoutThemes(page, proof, `selected-set-${label}-${width}`);
    };

    // Job editor -> target-set list -> the original entry with its draft.
    let card = await openManagedCard();
    await card.details.getByRole("link", { name: "Настроить задание", exact: true }).press("Enter");
    const jobName = page.getByRole("textbox", { name: "Имя", exact: true });
    const jobDraft = `${await jobName.inputValue()} ревью`;
    await jobName.fill(jobDraft);
    const jobEditorUrl = page.url();
    await page.getByRole("button", { name: "Наборы целей", exact: true }).click();
    const jobReturn = page.getByRole("link", { name: "Вернуться к заданию", exact: true });
    await expect(jobReturn).toBeVisible();
    await captureLayoutThemes(page, proof, `target-list-job-ru-${width}`);
    await jobReturn.click();
    await expect(page.getByRole("textbox", { name: "Имя", exact: true })).toHaveValue(jobDraft);
    await expect(page).toHaveURL(jobEditorUrl);
    await createFromList("Набор целей");
    await expect(page).toHaveURL(jobEditorUrl);
    await expect(jobName).toHaveValue(jobDraft);
    await page.goBack();
    await expect(card.heading).toBeFocused();
    await expect(page).toHaveURL(/item=/);

    // Create from the job editor keeps its unsaved guard and returns here.
    await card.details.getByRole("link", { name: "Настроить задание", exact: true }).press("Enter");
    await page.getByRole("button", { name: "Новый набор целей", exact: true }).click();
    await page.waitForURL(/\/playbooks\/settings\/target-sets\/new/);
    await expect(page.getByRole("heading", { name: "Создать набор целей", exact: true })).toBeVisible();
    await page.getByTestId("entity-editor-page").getByRole("textbox", { name: "Имя", exact: true }).fill("Черновик набора");
    await page.getByRole("button", { name: "Назад", exact: true }).press("Enter");
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Продолжить редактирование", exact: true }).press("Enter");
    await expect(page).toHaveURL(/\/playbooks\/settings\/target-sets\/new/);
    await page.getByRole("button", { name: "Назад", exact: true }).press("Enter");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Уйти без сохранения", exact: true }).press("Enter");
    await expect(page).toHaveURL(/\/playbooks\/jobs\/[^/]+\/edit/);
    await page.goBack();
    await expect(card.heading).toBeFocused();

    // Schedule editor -> target-set list -> the original entry with its draft.
    card = await openManagedCard();
    await card.details.getByRole("link", { name: "Запланировать", exact: true }).press("Enter");
    const scheduleName = page.getByRole("textbox", { name: "Имя", exact: true });
    const scheduleDraft = `${await scheduleName.inputValue()} ревью`;
    await scheduleName.fill(scheduleDraft);
    await page.getByRole("button", { name: "Наборы целей", exact: true }).click();
    const scheduleReturn = page.getByRole("link", { name: "Вернуться к расписанию", exact: true });
    await expect(scheduleReturn).toBeVisible();
    await scheduleReturn.click();
    await expect(scheduleName).toHaveValue(scheduleDraft);
    await createFromList("Набор для снимка");
    await expect(page.getByText("Хостов в снимке: 1", { exact: true })).toBeVisible();
    await expect(scheduleName).toHaveValue(scheduleDraft);
    await page.goBack();
    await expect(card.heading).toBeFocused();
    await expect(page).toHaveURL(/item=/);
    await captureLayoutThemes(page, proof, `schedule-return-ru-${width}`);
  });

  test(`restores inventory and assignment filters across target creation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    const proof = process.env.PIP853_PROOF_DIR;
    const writes = trackPlaybookWrites(page);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    const back = button("Назад");
    const returnFromTargets = async (trigger: Locator) => {
      const url = page.url();
      const index = await page.evaluate(() => history.state.idx as number);
      await trigger.press("Enter");
      await expect(page).toHaveURL(/\/target-sets\/new/);
      await expect(page.getByRole("radio", { name: "Статический" })).toBeVisible();
      await back.press("Enter");
      await expect(page).toHaveURL(url);
      expect(await page.evaluate(() => history.state.idx)).toBe(index);
    };
    await page.goto("/inventory/resources?entity=Devices&lang=ru&f.status=active");
    const listActions = button("Действия со списком");
    await expect(button("Фильтр: Статус")).toHaveText("1");
    await listActions.press("Enter");
    await returnFromTargets(page.getByRole("menuitem", { name: "Сохранить как набор целей", exact: true }));
    await expect(listActions).toBeFocused();
    await expect(listActions).toBeInViewport({ ratio: 1 });
    await expect(button("Фильтр: Статус")).toHaveText("1");
    await captureLayoutThemes(page, proof, `inventory-return-${width}`);

    await page.goto("/playbooks/settings/assignments?lang=ru");
    const filter = button("Фильтр: Включено");
    await filter.press("Enter");
    await page.getByRole("checkbox", { name: "Включено", exact: true }).press("Space");
    await page.keyboard.press("Escape");
    await expect(filter).toHaveText("1");
    const search = page.getByRole("main").getByRole("textbox").first();
    await search.fill("Проверка");
    const create = page.getByRole("banner").getByRole("button", { name: "Создать", exact: true });
    await expect(create).toBeEnabled();
    await create.press("Enter");
    const name = page.getByRole("textbox", { name: "Имя", exact: true });
    await name.fill("Черновик назначения");
    await returnFromTargets(button("Новый набор целей"));
    await expect(name).toHaveValue("Черновик назначения");
    const picker = page.getByRole("combobox", { name: /^Набор целей/ });
    await expect(picker).toBeFocused();
    await expect(picker).toBeInViewport({ ratio: 1 });
    await captureLayoutThemes(page, proof, `assignment-return-${width}`);
    await button("Отмена").press("Enter");
    await button("Продолжить редактирование").press("Enter");
    await expect(name).toHaveValue("Черновик назначения");
    await back.press("Enter");
    await button("Уйти без сохранения").press("Enter");
    await expect(create).toBeFocused();
    await expect(filter).toHaveText("1");
    await expect(search).toHaveValue("Проверка");
    await button("Сбросить фильтры").press("Enter");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(filter).toHaveText("");
    await expect(page.getByText("Назначений пока нет.", { exact: true })).toBeVisible();
    expect(writes).toEqual([]);
  });

  test(`keeps an edited assignment through a failed target refresh at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
    await page.addInitScript(() => {
      const fetch = window.fetch.bind(window);
      window.fetch = (input, options) => {
        const method = input instanceof Request ? input.method : options?.method ?? "GET";
        const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
        if (sessionStorage.getItem("refuse-target-refresh") && method === "GET" && url.pathname === "/api/v1/playbooks/target-sets") {
          return Promise.resolve(Response.json({ code: "UNAVAILABLE" }, { status: 503 }));
        }
        return fetch(input, options);
      };
    });
    await page.goto("/playbooks/settings/assignments?lang=ru&search=Original");
    const search = page.getByRole("main").getByRole("textbox").first();
    await expect(search).toHaveValue("Original");
    const created = await apiRequest(page, "POST", "/api/v1/playbooks/assignments", {
      data: { scope_kind: "global", job_template_id: "00000000-0000-4000-8000-000000000220",
        target_set_id: "00000000-0000-4000-8000-000000000201", name: "Проверка возврата" },
    });
    expect(created.status()).toBe(201);
    const writes = trackPlaybookWrites(page);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await search.fill("Проверка");
    const actions = button("Действия: Проверка возврата");
    await actions.press("Enter");
    await page.getByRole("menuitem", { name: "Редактировать" }).press("Enter");
    const name = page.getByRole("textbox", { name: "Имя", exact: true });
    await name.fill("Правка назначения");
    await button("Новый набор целей").press("Enter");
    await expect(page).toHaveURL(/\/target-sets\/new/);
    await page.getByRole("radio", { name: "Статический" }).click();
    await name.fill("Набор для назначения");
    await page.getByRole("button", { name: /app-node-02 Linux/ }).click();
    await page.evaluate(() => sessionStorage.setItem("refuse-target-refresh", "1"));
    await button("Создать").click();
    await expect(name).toHaveValue("Правка назначения");
    const retry = button("Повторить");
    await expect(retry).toBeEnabled();
    await expect(page.getByRole("alert").filter({ has: retry })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("combobox", { name: /^Набор целей/ })).toHaveText("Набор целей недоступен");
    await expect(button("Сохранить")).toBeDisabled();
    await expect(button("Назад")).toBeEnabled();
    await captureLayoutThemes(page, process.env.PIP853_PROOF_DIR, `assignment-retry-${width}`);
    await page.evaluate(() => sessionStorage.removeItem("refuse-target-refresh"));
    await retry.press("Enter");
    await expect(button("Сохранить")).toBeEnabled();
    await expect(name).toBeFocused();
    await expect(page.getByRole("combobox", { name: /^Набор целей/ })).toContainText("Набор для назначения");
    await button("Отмена").press("Enter");
    await button("Уйти без сохранения").press("Enter");
    await expect(actions).toBeFocused();
    await expect(actions).toBeInViewport({ ratio: 1 });
    await expect(search).toHaveValue("Проверка");
    expect(writes).toEqual(["/api/v1/playbooks/target-sets"]);
  });
}

function trackPlaybookWrites(page: Page) {
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== "GET" && path.startsWith("/api/v1/playbooks/") && !path.endsWith("/preview")) writes.push(path);
  });
  return writes;
}

test("treats the inventory selector as initial values, not unsaved edits", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto("/inventory/resources?entity=Devices&lang=ru");
  const listActions = page.getByRole("button", { name: "Действия со списком", exact: true });
  const open = async () => {
    await listActions.press("Enter");
    await page.getByRole("menuitem", { name: "Сохранить как набор целей", exact: true }).press("Enter");
  };
  const back = page.getByRole("button", { name: "Назад", exact: true });
  await open();
  await back.press("Enter");
  await expect(listActions).toBeFocused();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  await open();
  const name = page.getByTestId("entity-editor-page").getByRole("textbox", { name: "Имя", exact: true });
  await name.fill("Тестовый набор");
  await back.press("Enter");
  const confirm = page.getByRole("alertdialog");
  await confirm.getByRole("button", { name: "Продолжить редактирование" }).press("Enter");
  await expect(name).toHaveValue("Тестовый набор");
  await name.clear();
  await back.press("Enter");
  await expect(listActions).toBeFocused();
});

test("creates and edits a portal playbook, then prepares the saved revision", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    const refused = new Set<string>();
    window.fetch = (input, options) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
      const method = input instanceof Request ? input.method : options?.method ?? "GET";
      if (method === "POST" && url.origin === location.origin &&
        /^\/api\/v1\/playbooks\/projects(?:\/[^/]+\/revisions)?$/.test(url.pathname) && !refused.has(url.pathname)) {
        refused.add(url.pathname);
        return Promise.resolve(Response.json({ code: "UNAVAILABLE", message: "Synthetic save failure" }, { status: 503 }));
      }
      return fetch(input, options);
    };
  });
  const writes: string[] = [];
  const preparedRevisions: Array<string | null> = [];
  page.on("request", request => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname.startsWith("/api/v1/playbooks/") && request.method() !== "GET") writes.push(pathname);
    if (pathname.endsWith("/vars-schema")) preparedRevisions.push(searchParams.get("expected_revision_id"));
  });
  const proof = process.env.PIP800_PROOF_DIR;
  const name = "Synthetic portal check";
  const path = "checks/site.yml";
  const initialYaml = "---\n- name: First synthetic revision\n  hosts: all\n  tasks: []";
  const nextYaml = initialYaml.replace("First", "Second");
  const catalogPath = "/playbooks/catalog?source=own&search=portal&lang=en";
  await page.goto(catalogPath);
  await page.getByRole("button", { name: "Create", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "Create in portal", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "New playbook" })).toBeVisible();
  const nameField = page.getByRole("textbox", { name: "Name", exact: true });
  const pathField = page.getByRole("textbox", { name: "Playbook file path" });
  const yaml = page.getByRole("textbox", { name: "Playbook YAML" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(pathField).toHaveValue("site.yml");
  await expect(save).toBeDisabled();
  await nameField.fill(name);
  await pathField.fill("../site.yml");
  await yaml.fill(initialYaml);
  await save.press("Enter");
  await expect(pathField).toHaveAccessibleDescription(/relative .yml or .yaml path/);
  await pathField.fill(path);
  await yaml.fill("plays: [");
  await save.press("Enter");
  await expect(yaml).toHaveAccessibleDescription(/YAML list of plays/);
  expect(writes).toEqual([]);
  await yaml.fill(initialYaml);
  await save.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Could not save the playbook");
  await expect(nameField).toHaveValue(name);
  await expect(pathField).toHaveValue(path);
  await expect(yaml).toContainText("First synthetic revision");
  expect(writes).toEqual([]);
  await expectManagementCanvas(page);
  await captureLayoutThemes(page, proof, "create-retry-en-320");
  await save.press("Enter");

  await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/files\?/);
  const projectUrl = new URL(page.url());
  expect(projectUrl.searchParams.get("returnTo")).toBe(catalogPath);
  const projectApi = `/api/v1${projectUrl.pathname.replace(/\/files$/, "")}`;
  const project = await apiRequest(page, "GET", projectApi);
  expect(project.ok()).toBe(true);
  const firstRevision = (await project.json() as { current_revision_id: string }).current_revision_id;
  expect(firstRevision).toMatch(/^[0-9a-f-]{36}$/);
  const expectedEntries = (text: string) => [{ path, content: { kind: "file", executable: false, bytes: [...new TextEncoder().encode(text)] } }];
  const first = await apiRequest(page, "GET", `${projectApi}/revisions/${firstRevision}`);
  expect(first.ok()).toBe(true);
  expect(await first.json()).toMatchObject({ entries: expectedEntries(initialYaml) });
  await expect(page.getByRole("textbox", { name: "Content", exact: true })).toContainText("First synthetic revision");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("link", { name: "Create job", exact: true }).press("Enter");
  await expect(page).toHaveURL(/\/playbooks\/jobs\/new\?/);
  const jobParams = new URL(page.url()).searchParams;
  expect(jobParams.get("revision_id")).toBe(firstRevision);
  expect(jobParams.get("entrypoint")).toBe(path);
  await expect(page.getByRole("combobox", { name: "Revision", exact: true })).toContainText(/Current revision|Pinned revision/);
  await expect(page.getByRole("combobox", { name: "Revision", exact: true })).not.toContainText(firstRevision);
  await expect(nameField).toHaveValue(name);
  await page.getByRole("combobox", { name: "Revision policy", exact: true }).click();
  await page.getByRole("option", { name: "Current project revision", exact: true }).click();
  await page.getByRole("combobox", { name: "Execution environment", exact: true }).click();
  await page.getByRole("option", { name: "Synthetic demo environment", exact: true }).click();
  await page.getByRole("combobox", { name: /target set/i }).click();
  await page.getByRole("option", { name: /^Synthetic demo targets Static ·/ }).click();
  await save.press("Enter");

  const card = page.getByRole("region", { name, exact: true });
  await expect(card.getByRole("heading", { name, exact: true })).toBeFocused();
  const cardPath = new URL(page.url()).pathname + new URL(page.url()).search;
  const jobId = new URL(page.url()).searchParams.get("item");
  expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
  const saved = await apiRequest(page, "GET", `/api/v1/playbooks/job-templates/${jobId}`);
  expect(saved.ok()).toBe(true);
  expect(await saved.json()).toMatchObject({ playbook_paths: [path], revision: { kind: "current" } });
  await expect(card.getByText(firstRevision, { exact: true })).toHaveCount(0);
  await card.getByRole("link", { name: "Project files", exact: true }).press("Enter");
  const editor = page.getByRole("textbox", { name: "Content", exact: true });
  await editor.fill(nextYaml);
  await save.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Your draft is preserved");
  await expect(editor).toContainText("Second synthetic revision");
  await page.getByRole("button", { name: "Back", exact: true }).press("Enter");
  const discard = page.getByRole("alertdialog");
  await expect(discard).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(discard).toBeHidden();
  await expect(editor).toContainText("Second synthetic revision");
  await save.press("Enter");
  await expect(save).toBeDisabled();
  await expect(editor).toContainText("Second synthetic revision");
  await captureLayoutThemes(page, proof, "edited-playbook-en-1440");
  const updated = await apiRequest(page, "GET", projectApi);
  expect(updated.ok()).toBe(true);
  const nextRevision = (await updated.json() as { current_revision_id: string }).current_revision_id;
  expect(nextRevision).toMatch(/^[0-9a-f-]{36}$/);
  expect(nextRevision).not.toBe(firstRevision);
  const current = await apiRequest(page, "GET", `${projectApi}/revisions/${nextRevision}`);
  const previous = await apiRequest(page, "GET", `${projectApi}/revisions/${firstRevision}`);
  expect(await current.json()).toMatchObject({ entries: expectedEntries(nextYaml) });
  expect(await previous.json()).toEqual(await first.json());
  await page.getByRole("button", { name: "Back", exact: true }).press("Enter");
  await expect(page).toHaveURL(new URL(cardPath, page.url()).toString());
  await expect(card.getByText(nextRevision, { exact: true })).toHaveCount(0);
  await card.getByRole("button", { name: "Prepare launch", exact: true }).press("Enter");
  const dialog = page.getByRole("dialog", { name: "Prepare launch", exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Review launch", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("textbox", { name: "Name or address", exact: true })).toBeVisible();
  expect(preparedRevisions).toEqual([nextRevision]);
  expect(writes).toEqual(["/api/v1/playbooks/projects", "/api/v1/playbooks/job-templates", `${projectApi}/revisions`]);
});

for (const copy of [
  { lang: "en", name: "Name", cancel: "Cancel", continue: "Continue editing", leave: "Leave without saving" },
  { lang: "ru", name: "Имя", cancel: "Отмена", continue: "Продолжить редактирование", leave: "Уйти без сохранения" },
]) {
  for (const width of [1440, 320]) {
    test(`protects the project draft until the author confirms leaving: ${copy.lang} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 320 ? 720 : 900 });
      let saves = 0;
      page.on("request", request => {
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/v1/playbooks/projects") saves++;
      });
      await page.goto(`/playbooks/projects/new?lang=${copy.lang}`);
      const field = page.getByRole("textbox", { name: copy.name, exact: true });
      const cancel = page.getByRole("button", { name: copy.cancel, exact: true });
      await field.fill("Unsaved project");
      const dialog = page.getByRole("alertdialog", { name: `${copy.leave}?`, exact: true });
      const continueEditing = dialog.getByRole("button", { name: copy.continue, exact: true });
      const leave = dialog.getByRole("button", { name: copy.leave, exact: true });

      await cancel.press("Enter");
      await expect(continueEditing).toBeFocused();
      await expect(continueEditing).toHaveCSS("outline-width", "1px");
      await expect(leave).toBeVisible();
      await captureLayoutThemes(page, process.env.PIPING_UI_PROOF_DIR, `discard-project-${copy.lang}-${width}`);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(cancel).toBeFocused();
      await expect(field).toHaveValue("Unsaved project");

      await cancel.press("Enter");
      await continueEditing.press("Enter");
      await expect(dialog).toHaveCount(0);
      await expect(field).toHaveValue("Unsaved project");
      await cancel.press("Enter");
      await leave.press("Enter");
      await expect(page).toHaveURL(/\/playbooks\/projects(?:\?|$)/);
      await expect(page.getByText("Unsaved project", { exact: true })).toHaveCount(0);
      expect(saves).toBe(0);
    });
  }
}

test("opens portal files read-only without project Update", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, options) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
      const response = await fetch(input, options);
      if (url.origin !== location.origin || url.pathname !== "/api/v1/auth/me" || !response.ok) return response;
      const user = await response.json();
      const allowed = (item: { action: string; resource_type: string }) =>
        item.resource_type !== "PLAYBOOK_PROJECT" || item.action !== "UPDATE";
      return Response.json({ ...user, capabilities: user.capabilities.filter(allowed), ui_capabilities: user.ui_capabilities.filter(allowed) });
    };
  });
  const writes: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/playbooks/") && request.method() !== "GET") writes.push(pathname);
  });
  await page.goto("/playbooks/catalog?source=own&search=certificate&lang=ru");
  await page.getByRole("button", { name: /Synthetic certificate check/ }).press("Enter");
  const card = page.getByRole("region", { name: "Synthetic certificate check", exact: true });
  await card.getByRole("link", { name: "Файлы проекта" }).press("Enter");
  await expect(page.getByText("Только чтение", { exact: true })).toBeVisible();
  const editor = page.getByRole("textbox", { name: "Содержимое" });
  await expect(editor).toHaveAttribute("contenteditable", "false");
  await expect(page.getByRole("button", { name: "Сохранить", exact: true })).toHaveCount(0);
  await captureLayoutThemes(page, process.env.PIP800_PROOF_DIR, "read-only-ru-390");
  await page.getByRole("button", { name: "Назад", exact: true }).press("Enter");
  await expect(card.getByRole("heading", { name: "Synthetic certificate check" })).toBeFocused();
  expect(writes).toEqual([]);
});

test("connects Git and saves an entrypoint from the exact imported revision", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const posts: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/v1/playbooks/") && request.method() === "POST") posts.push(pathname);
  });
  await page.goto("/playbooks/catalog?source=own&lang=en");
  await page.getByRole("button", { name: "Create", exact: true }).press("Enter");
  await page.getByRole("menuitem", { name: "Connect Git", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "Connect Git" })).toBeVisible();
  await page.getByRole("textbox", { name: "Name" }).fill("Synthetic imported project");
  await page.getByRole("textbox", { name: "Repository URL" }).fill("https://git.example.test/new-playbooks.git");
  await page.getByRole("textbox", { name: "Branch or commit" }).fill("ops-checks");
  await page.getByRole("button", { name: "Save and continue" }).click();

  await expect(page).toHaveURL(/\/playbooks\/projects\/[^/]+\/source\?/);
  const sourcePath = new URL(page.url()).pathname.replace(/\/source$/, "");
  const main = page.getByRole("main");
  await expect(main.getByText("https://git.example.test/new-playbooks.git · ops-checks", { exact: true })).toBeVisible();
  const fetchRevision = page.getByRole("button", { name: "Fetch revision", exact: true });
  await expect(main.getByText("Packaged Ansible", { exact: true })).toBeVisible();
  await expect(main.getByText("Installation default", { exact: true })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Execution environment", exact: true })).toHaveCount(0);
  await expect(fetchRevision).toBeEnabled();
  await fetchRevision.click();
  const importedCommit = main.getByText("0".repeat(8), { exact: true });
  await expect(importedCommit).toBeVisible();
  await expect(importedCommit).toHaveAttribute("title", "0".repeat(40));
  const proof = process.env.PIP799_PROOF_DIR;
  await captureLayoutThemes(page, proof, "git-source-en-390");

  await page.getByRole("link", { name: "Choose playbook" }).click();
  await expect(page).toHaveURL(/\/playbooks\/jobs\/new\?.*revision_id=/);
  const expectedRevision = new URL(page.url()).searchParams.get("revision_id");
  await expect(page.getByRole("combobox", { name: "Revision", exact: true })).toContainText(/Current revision|Pinned revision/);
  await expect(page.getByRole("combobox", { name: "Revision", exact: true })).not.toContainText(expectedRevision!);
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Synthetic imported check");
  const entrypoints = page.getByRole("combobox", { name: "Playbook files", exact: true });
  await entrypoints.click();
  await expect(page.getByRole("option", { name: "inventory.yml", exact: true })).toHaveCount(0);
  await page.getByRole("option", { name: "site.yml", exact: true }).click();
  await page.getByRole("combobox", { name: /target set/i }).click();
  await page.getByRole("option", { name: /^Synthetic demo targets Static ·/ }).click();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/playbooks\/catalog\?source=own&search=Synthetic\+imported\+check&item=/);
  await expect(page.getByRole("region", { name: "Synthetic imported check", exact: true })).toBeVisible();
  const jobId = new URL(page.url()).searchParams.get("item");
  expect(jobId).toMatch(/^[0-9a-f-]{36}$/);
  const saved = await apiRequest(page, "GET", `/api/v1/playbooks/job-templates/${jobId}`);
  expect(saved.ok()).toBe(true);
  expect(await saved.json()).toMatchObject({ playbook_paths: ["site.yml"], revision: { kind: "fixed", revision_id: expectedRevision } });
  expect(posts).toEqual(["/api/v1/playbooks/projects", `/api/v1${sourcePath}/sync`, "/api/v1/playbooks/job-templates"]);
});

test("explains missing environments without fetching a Git revision", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, options) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.origin);
      const method = input instanceof Request ? input.method : options?.method ?? "GET";
      if (method === "GET" && url.origin === location.origin && url.pathname === "/api/v1/playbooks/execution-environments/default") {
        return Promise.resolve(Response.json({ code: "NOT_FOUND", message: "No default environment" }, { status: 404 }));
      }
      if (method === "GET" && url.origin === location.origin && url.pathname === "/api/v1/playbooks/execution-environments") {
        return Promise.resolve(Response.json({ items: [], total: 0, limit: 100, offset: 0 }));
      }
      return fetch(input, options);
    };
  });
  const writes: string[] = [];
  page.on("request", request => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/v1/playbooks/")) writes.push(request.url());
  });
  await page.goto("/playbooks/projects/00000000-0000-4000-8000-000000000216/source?lang=en");
  await expect(page.getByRole("heading", { name: "Synthetic Git project" })).toBeVisible();
  await expect(page.getByText("No default execution environment is selected or available. Choose one deliberately to launch.")).toBeVisible();
  await expect(page.getByText("No enabled execution environment can fetch this repository.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Fetch revision", exact: true })).toBeDisabled();
  await captureLayoutThemes(page, process.env.PIP799_PROOF_DIR, "git-source-no-environment-1440");
  expect(writes).toEqual([]);
});

test("keeps the confirmed Git revision when fetching the ref is refused", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, options) => {
      if (input instanceof Request && input.method === "POST" &&
          new URL(input.url).pathname === "/api/v1/playbooks/projects/00000000-0000-4000-8000-000000000216/sync") {
        return Promise.resolve(Response.json({ code: "EXTERNAL_ERROR", reason_code: "reference_not_found", message: "Private runner detail" }, { status: 502 }));
      }
      return fetch(input, options);
    };
  });
  await page.goto("/playbooks/projects/00000000-0000-4000-8000-000000000216/source?lang=ru");
  const main = page.getByRole("main");
  const commit = main.getByText(/^[0-9a-f]{8}$/);
  const choose = main.getByRole("link", { name: "Выбрать плейбук" });
  await expect(commit).toBeVisible();
  const previousOid = await commit.textContent();
  const fullOid = await commit.getAttribute("title");
  expect(fullOid).toMatch(/^[0-9a-f]{40}$/);
  expect(fullOid!.slice(0, 8)).toBe(previousOid);
  await main.getByText("Packaged Ansible", { exact: true }).waitFor();
  const previousChoice = await choose.getAttribute("href");
  const fetchRevision = main.getByRole("button", { name: "Получить ревизию" });
  await fetchRevision.click();
  await expect(main.getByRole("alert")).toHaveText("Проверьте ветку, тег или коммит: значение некорректно или не найдено.");
  await expect(main.getByText("Private runner detail")).toHaveCount(0);
  await expect(commit).toHaveText(previousOid!);
  await expect(commit).toHaveAttribute("title", fullOid!);
  await expect(choose).toHaveAttribute("href", previousChoice!);
  await expect(fetchRevision).toBeEnabled();
  await captureLayoutThemes(page, process.env.PIP799_PROOF_DIR, "git-source-ref-refused-ru-1440");
});

test("keeps a named Git runner selected when its generation changes", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 850 });
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window);
    let generation = 1;
    window.fetch = async (input, options) => {
      const { pathname, origin } = new URL(input instanceof Request ? input.url : String(input), location.origin);
      if (origin === location.origin && pathname === "/api/v1/auth/me") {
        const response = await fetch(input, options);
        if (!response.ok) return response;
        const user = await response.json() as { capabilities: unknown[]; ui_capabilities: unknown[] };
        const grant = { action: "EXECUTE_NATIVE", resource_type: "SITE_RUNNER" };
        return Response.json({ ...user, capabilities: [...user.capabilities, grant], ui_capabilities: [...user.ui_capabilities, grant] });
      }
      if (origin === location.origin && pathname === "/api/v1/playbooks/site-runners") {
        return Response.json({ items: [{
          runner_id: "00000000-0000-4000-8000-000000000841",
          name: "Synthetic build room",
          site_id: "00000000-0000-4000-8000-000000000842",
          site_name: "Synthetic site",
          generation,
          status: "online",
        }] });
      }
      if (input instanceof Request && input.method === "POST" && pathname === "/api/v1/playbooks/projects/00000000-0000-4000-8000-000000000216/sync") {
        generation += 1;
        return Response.json({ code: "CONFLICT", message: "Runner changed" }, { status: 409 });
      }
      return fetch(input, options);
    };
  });
  await page.goto("/playbooks/projects/00000000-0000-4000-8000-000000000216/source?lang=en");
  const main = page.getByRole("main");
  const picker = main.getByRole("combobox", { name: "Site runner" });
  const fetchRevision = main.getByRole("button", { name: "Fetch revision" });
  const commit = main.getByText(/^[0-9a-f]{8}$/);
  await expect(commit).toBeVisible();
  const previousOid = await commit.textContent();
  const fullOid = await commit.getAttribute("title");
  expect(fullOid).toMatch(/^[0-9a-f]{40}$/);
  expect(fullOid!.slice(0, 8)).toBe(previousOid);
  await expect(picker).toHaveText("Bundled runner");
  await picker.press("Enter");
  await page.getByRole("option", { name: /Synthetic build room/ }).click();
  await expect(fetchRevision).toBeEnabled();
  await fetchRevision.press("Enter");
  await expect(main.getByRole("status").filter({ hasText: "generation changed" })).toBeVisible();
  await expect(fetchRevision).toBeDisabled();
  await expect(commit).toHaveText(previousOid!);
  await expect(commit).toHaveAttribute("title", fullOid!);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const proof = process.env.PIP799_PROOF_DIR;
  await captureLayoutThemes(page, proof, "git-source-runner-rotated-en-320");
  const refresh = main.getByRole("button", { name: "Refresh", exact: true });
  await refresh.scrollIntoViewIfNeeded();
  await expect(refresh).toBeInViewport({ ratio: 1 });
  await page.setViewportSize({ width: 1440, height: 900 });
  await captureLayoutThemes(page, proof, "git-source-runner-rotated-en-1440");
  await picker.scrollIntoViewIfNeeded();
  await picker.click();
  await page.getByRole("option", { name: /Synthetic build room/ }).click();
  await expect(fetchRevision).toBeEnabled();
  await expect(commit).toHaveText(previousOid!);
});

test.describe("playbooks UX", () => {
  test("keeps setup pages focused on the current resource", async ({
    appPage: page,
  }) => {
    await page.goto("/playbooks/settings/execution-environments");
    await page.waitForLoadState("networkidle");
    await expectRoutedPage(page);

    await expect(page.getByTestId("playbooks-workflow")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /New playbook|Новый плейбук/i })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Run playbook|Запустить плейбук/i })).toHaveCount(0);
    await expect(
      page.getByRole("button", {
        name: /^(Create|Создать)$/i,
      }),
    ).toBeVisible();

    const setupNavigation = page.getByRole("navigation", {
      name: /^Settings sections$|^Разделы настроек$/i,
    });
    const executionEnvironmentsLink = setupNavigation.getByRole("link", {
      name: /^Execution Environments$|^Среды выполнения$/i,
    });
    const targetSetsLink = setupNavigation.getByRole("link", {
      name: /^Target Sets$|^Наборы целей$/i,
    });
    await expect(executionEnvironmentsLink).toHaveAttribute("aria-current", "page");
    await expect(targetSetsLink).toHaveAttribute("href", /\/playbooks\/settings\/target-sets$/);
    await expect(targetSetsLink).not.toHaveAttribute("aria-current", "page");
    await targetSetsLink.focus();
    await targetSetsLink.press("Enter");
    await expect(page).toHaveURL(/\/playbooks\/settings\/target-sets$/);
    await expectRoutedPage(page);
    await expect(page.getByRole("heading", { name: /Target sets|Наборы целей/i })).toBeVisible();
    await expect(targetSetsLink).toHaveAttribute("aria-current", "page");
    await expect(executionEnvironmentsLink).not.toHaveAttribute("aria-current", "page");
    await expect(page.getByTestId("playbooks-workflow")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Run playbook|Запустить плейбук/i })).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /^(Create|Создать)$/i }),
    ).toBeVisible();
  });

  test("opens execution environment details from the row", async ({
    appPage: page,
  }) => {
    await page.goto("/playbooks/settings/execution-environments");
    await page.waitForLoadState("networkidle");
    await expectRoutedPage(page);

    const row = page.locator("tr", { hasText: "Synthetic demo environment" }).first();
    await expect(row).toBeVisible();
    const trigger = row.getByRole("button", { name: "Synthetic demo environment", exact: true });
    await expect(row.getByRole("button")).toHaveCount(1);
    await trigger.press("Enter");

    const dialog = page.getByRole("dialog", { name: "Synthetic demo environment" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("piping-ansible-runner:local")).toBeVisible();

    await dialog.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await row.getByText("piping-ansible-runner:local").click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("piping-ansible-runner:local")).toBeVisible();
    await dialog.getByRole("button", { name: /^(Close|Закрыть)$/i }).last().click();
    await expect(trigger).toBeFocused();
  });

  test("shows the installation-owned environment as read-only", async ({ page }) => {
    await page.goto("/playbooks/settings/execution-environments?lang=en");
    await expectRoutedPage(page);
    const row = page.locator("tr", { hasText: "Packaged Ansible" }).first();
    await expect(row).toBeVisible();
    await expect(row.getByText("Installation-managed", { exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: /edit|delete|save/i })).toHaveCount(0);
    await row.getByRole("button", { name: "Packaged Ansible" }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Packaged Ansible" });
    await expect(dialog.getByText(
      "The installation owns this environment's image and settings. You cannot edit or remove it; create a job template to choose when it runs.",
      { exact: true },
    )).toBeVisible();
    await expect(dialog.getByRole("button", { name: /edit|delete|save/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("keeps a stable collection anchor when a refetch removes the preview row", async ({ appPage: page }) => {
    await page.goto("/playbooks/settings/execution-environments?lang=en");
    const row = page.locator("tr", { hasText: "Synthetic demo environment" });
    await expect(row).toBeVisible();
    const response = await apiRequest(page, "GET", "/api/v1/playbooks/execution-environments");
    const data = await response.json() as { items: { id: string; name: string }[] };
    expect(data.items).toHaveLength(2);
    expect(data.items.map(item => item.name).sort()).toEqual(["Packaged Ansible", "Synthetic demo environment"]);
    await row.getByRole("button", { name: "Synthetic demo environment" }).press("Enter");
    const dialog = page.getByRole("dialog", { name: "Synthetic demo environment" });
    await expect(dialog).toBeVisible();
    await page.evaluate(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const request = new Request(input, init);
        const url = new URL(request.url);
        if (request.method === "GET" && url.pathname === "/api/v1/playbooks/execution-environments") {
          return Response.json({
            items: [{
              id: "00000000-0000-4000-8000-000000000999",
              name: "Surviving runner",
              description: "Synthetic surviving runner",
              image: "piping-ansible-runner:local",
              pull_policy: "if_not_present",
              runner_group: "default",
              enabled: true,
              env: {},
              settings: {},
              metadata: {},
              created_at: "2026-06-01T00:00:00Z",
              updated_at: "2026-06-01T00:00:00Z",
            }],
            total: 1,
            limit: 100,
            offset: 0,
          });
        }
        return original(request);
      };
    });
    await page.getByRole("button", { name: "Refresh", includeHidden: true }).evaluate(button => {
      if (!(button instanceof HTMLButtonElement)) throw new Error("Refresh must be a button");
      button.click();
    });
    await expect(row).toHaveCount(0);
    await expect(page.locator("tr", { hasText: "Surviving runner" })).toBeVisible();
    await expect(dialog).toBeVisible();
    await dialog.press("Escape");
    await expect(page.getByRole("region", { name: "Execution environments", exact: true })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.locator(":focus")).not.toHaveText(/Skip to content/);
  });
});

const MANAGED_LAUNCH_PATH = "/api/v1/playbooks/managed-launches";
const MANAGED_PREVIEW_PATH = `${MANAGED_LAUNCH_PATH}/preview`;

test("native catalogue preparation reports unavailable secret metadata and retries without queueing", async ({ page }) => {
  const writes: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/playbooks/") && request.method() !== "GET") writes.push(path);
  });
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    let attempts = 0;
    window.fetch = async (input, options) => {
      const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
      const url = new URL(request.url);
      if (request.method !== "GET" || url.origin !== location.origin) return original(input, options);
      if (url.pathname === "/api/v1/automation-secrets") {
        attempts += 1;
        return attempts === 1
          ? Response.json({ code: "UNAVAILABLE", message: "Synthetic refusal" }, { status: 503 })
          : Response.json({ items: [] });
      }
      const response = await original(input, options);
      if (!response.ok || url.pathname !== "/api/v1/playbooks/job-templates/00000000-0000-4000-8000-000000000197") return response;
      const job = await response.json() as { options: Record<string, unknown> };
      return Response.json({ ...job, options: { ...job.options, secret_refs: { DEMO_REFERENCE: "00000000-0000-4000-8000-000000000999" } } });
    };
  });
  await page.goto("/playbooks/catalog?source=own&search=certificate&lang=en");
  await expectRoutedPage(page);
  await page.getByRole("button", { name: /Synthetic certificate check/ }).press("Enter");
  await page.getByRole("region", { name: "Synthetic certificate check", exact: true })
    .getByRole("button", { name: "Prepare launch", exact: true }).press("Enter");
  const card = page.getByRole("dialog");
  await expect(card.getByRole("alert")).toContainText("The job's secrets could not be loaded");
  await card.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(card.getByRole("alert")).toContainText("1 referenced secrets are missing or have no value.");
  await expect(card.getByRole("button", { name: "Launch", exact: true })).toBeDisabled();
  await expect(card.getByRole("button", { name: "Review launch", exact: true })).toHaveCount(0);
  expect(writes).toEqual([]);
});

test("native confirmation explains a disabled job and rechecks it without discarding parameters", async ({ page }) => {
  type FixtureWindow = Window & { nativeJobFixture?: { enabled: boolean; submissions: number } };
  await page.setViewportSize({ width: 320, height: 650 });
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    const fixture = { enabled: true, submissions: 0 };
    (window as FixtureWindow).nativeJobFixture = fixture;
    const jobPath = "/api/v1/playbooks/job-templates/00000000-0000-4000-8000-000000000197";
    window.fetch = async (input, options) => {
      const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
      const url = new URL(request.url);
      if (url.origin === location.origin && url.pathname === `${jobPath}/launch` && request.method === "POST") {
        fixture.submissions++;
        fixture.enabled = false;
        return Response.json({ code: "403", message: "Job template is disabled", reason_code: "403" }, { status: 403 });
      }
      const response = await original(input, options);
      if (!response.ok || url.origin !== location.origin || url.pathname !== jobPath || request.method !== "GET") return response;
      return Response.json({ ...await response.json(), enabled: fixture.enabled });
    };
  });
  await page.goto("/playbooks/catalog?source=own&search=certificate&lang=en");
  await expectRoutedPage(page);
  await page.getByRole("button", { name: /Synthetic certificate check/ }).press("Enter");
  const prepare = page.getByRole("button", { name: "Prepare launch", exact: true });
  await prepare.press("Enter");
  const dialog = page.getByRole("dialog");
  const message = dialog.getByRole("textbox", { name: /Message/ });
  await message.fill("Keep this draft");
  const launch = dialog.getByRole("button", { name: "Launch", exact: true });
  await launch.press("Enter");

  const reason = dialog.getByRole("alert");
  await expect(reason).toHaveText(/This job is disabled\. Enable it in the job settings/);
  await expect(reason).toBeFocused();
  await expect(reason).toBeInViewport({ ratio: 1 });
  expect(await reason.evaluate(el => el.matches(":focus-visible"))).toBe(true);
  await expect(launch).toBeDisabled();
  await expectMobileAction(launch);
  await expect(message).toHaveValue("Keep this draft");
  const proof = process.env.PIP831_PROOF_DIR;
  await captureLayoutThemes(page, proof, "job-disabled-320");

  await page.keyboard.press("Tab");
  const recheck = dialog.getByRole("button", { name: "Check job again" });
  await expect(recheck).toBeFocused();
  await expectMobileAction(recheck);
  await page.keyboard.press("Enter");
  await expect(reason).toBeFocused();
  await expect(launch).toBeDisabled();
  await page.evaluate(() => {
    const fixture = (window as FixtureWindow).nativeJobFixture;
    if (!fixture) throw new Error("Missing native job fixture");
    fixture.enabled = true;
  });
  await recheck.press("Enter");
  await expect(reason).toHaveCount(0);
  await expect(dialog.getByRole("heading", { name: "Prepare launch" })).toBeFocused();
  await expect(launch).toBeEnabled();
  await expect(message).toHaveValue("Keep this draft");
  await captureLayoutThemes(page, proof, "job-rechecked-320");
  await page.keyboard.press("Escape");
  await expect(prepare).toBeFocused();
  expect(await page.evaluate(() => (window as FixtureWindow).nativeJobFixture?.submissions)).toBe(1);
});

type PlaybookWrite = { path: string; body: unknown };
type NetworkResponse = Awaited<ReturnType<Page["waitForResponse"]>>;

/** Playwright's request events omit streamed MSW bodies; observe the app's fetch input. */
async function observePlaybookPosts(page: Page, options: { firstConfirmStatus?: 403 | 409; holdFirstConfirm?: boolean; paginateHosts?: boolean } = {}) {
  await page.addInitScript(({ firstConfirmStatus, holdFirstConfirm, paginateHosts, confirmPath }) => {
    const original = window.fetch.bind(window);
    const posts: Array<Promise<PlaybookWrite>> = [];
    (window as Window & { playbookPosts?: typeof posts }).playbookPosts = posts;
    let refused = false;
    window.fetch = async (input, options) => {
      const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
      const url = new URL(request.url);
      if (url.origin !== location.origin) return original(input, options);
      if (request.method === "POST" && url.pathname.startsWith("/api/v1/playbooks/")) {
        posts.push(request.clone().json().then((body: unknown) => ({ path: url.pathname, body })));
        if (firstConfirmStatus && !refused && url.pathname === confirmPath) {
          refused = true;
          if (holdFirstConfirm) await new Promise<void>(resolve => {
            (window as Window & { completeDemoConfirm?: () => void }).completeDemoConfirm = resolve;
          });
          return Response.json({ code: firstConfirmStatus === 403 ? "FORBIDDEN" : "CONFLICT", message: "Synthetic launch refusal" }, { status: firstConfirmStatus });
        }
      }
      if (paginateHosts && request.method === "GET" && url.pathname === "/api/v1/connections/targets"
        && url.searchParams.get("limit") === "50" && !url.searchParams.get("search")) {
        const offset = Number(url.searchParams.get("offset") ?? 0);
        url.searchParams.set("offset", "0");
        url.searchParams.set("limit", "100");
        const response = await original(url);
        if (!response.ok) return response;
        const data = await response.json() as { items: Array<{ id: string; name: string }> };
        const tail = data.items.find(target => target.name === "fra-db-01");
        if (!tail) return Response.json(data);
        const pageOne = Array.from({ length: 50 }, (_, index) => ({
          ...tail,
          id: `00000000-0000-4000-8020-${String(index).padStart(12, "0")}`,
          name: `Synthetic paging host ${index + 1}`,
        }));
        const targets = [...pageOne, tail];
        return Response.json({ items: targets.slice(offset, offset + 50), total: targets.length, limit: 50, offset });
      }
      return original(input, options);
    };
  }, { ...options, confirmPath: MANAGED_LAUNCH_PATH });
  return () => page.evaluate(() => Promise.all((window as Window & { playbookPosts?: Array<Promise<PlaybookWrite>> }).playbookPosts ?? []));
}

/** Check one inventory row and return the id the selection is keyed by. */
async function checkHostRow(page: Page, hostname: string): Promise<string> {
  const checkbox = page.getByRole("row", { name: new RegExp(hostname) }).getByRole("checkbox");
  const id = (await checkbox.getAttribute("value")) ?? "";
  expect(id, hostname).toMatch(/^[0-9a-f-]{36}$/);
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  return id;
}

async function selectOption(root: Locator | Page, label: string, option: string): Promise<void> {
  await root.getByRole("combobox", { name: label, exact: true }).click({ timeout: 10_000 });
  await root.getByRole("option", { name: option, exact: true }).click({ timeout: 10_000 });
}

async function clickAndWaitForResponse(
  page: Page,
  trigger: Locator,
  method: string,
  path: string,
): Promise<NetworkResponse> {
  const response = page.waitForResponse(
    (candidate) => candidate.request().method() === method && new URL(candidate.url()).pathname === path,
  );
  await trigger.click();
  return response;
}

async function listCollection<T>(
  page: Page,
  path: string,
  params: Record<string, string | number> = {},
): Promise<T[]> {
  const response = await apiRequest(page, "GET", path, { params: { limit: 100, offset: 0, ...params } });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { items: T[] }).items;
}

test.describe("managed launch from a host card", () => {
  const first = { name: "web-prod-01", id: "00000000-0000-4000-8001-000000000001" };
  const second = { name: "db-primary-01", id: "00000000-0000-4000-8001-000000000002" };
  const templateId = "00000000-0000-4000-8000-000000000220";
  const targetSetId = "00000000-0000-4000-8000-000000000201";
  const revisionId = "00000000-0000-4000-8000-000000000199";
  const actionName = "Synthetic host launch";

  async function seed(page: Page, lang: "en" | "ru") {
    await page.goto(`/connections?lang=${lang}`);
    await expectRoutedPage(page);
    const targetSet = await apiRequest(page, "PATCH", `/api/v1/playbooks/target-sets/${targetSetId}`, {
      data: { mode: "static", members: [first, second].map((host, sort_order) => ({
        target_kind: "connection_target", target_id: host.id, source_kind: "device", source_id: host.id, sort_order,
      })) },
    });
    expect(targetSet.ok(), await targetSet.text()).toBe(true);
    const assignment = await apiRequest(page, "POST", "/api/v1/playbooks/assignments", {
      data: { scope_kind: "global", job_template_id: templateId, target_set_id: targetSetId, quick_action_enabled: true, name: actionName },
    });
    expect(assignment.status()).toBe(201);
  }

  const exactLaunch = (target: typeof first) => ({
    source: { kind: "template", template_id: templateId, revision_id: revisionId }, target_ids: [target.id],
  });

  test("opens without executing, locks each host and opens the returned result", async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const readPosts = await observePlaybookPosts(page);
    await seed(page, "en");
    const setupPosts = (await readPosts()).length;
    const launches = async () => (await readPosts()).slice(setupPosts);
    const groupReads: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (request.method() === "GET" && path.startsWith("/api/v1/playbooks/run-groups/")) groupReads.push(path);
    });
    await page.getByRole("button", { name: "Cards", exact: true }).click();
    const firstCard = page.getByTestId(`host-card-${first.id}`);
    const cardButton = firstCard.getByRole("button", { name: `Select target ${first.name}`, exact: true });
    await cardButton.focus();
    const menuTrigger = firstCard.getByTestId(`quick-access-${first.id}`);
    await menuTrigger.press("ArrowDown");
    await page.getByRole("menuitem", { name: `Playbook · ${actionName}` }).press("Enter");
    const fromMenu = page.getByRole("dialog", { name: "Prepare launch" });
    await expect(fromMenu.getByText("Selected hosts: 1", { exact: true })).toBeVisible();
    expect(await launches()).toEqual([]);
    await fromMenu.getByRole("button", { name: "Back", exact: true }).press("Enter");
    await expect(fromMenu).toBeHidden();
    await expect(firstCard.locator(":focus")).toHaveCount(1);
    const open = async (target: typeof first) => {
      await page.getByRole("button", { name: `Select target ${target.name}`, exact: true }).press("Enter");
      const inspector = page.getByRole("complementary", { name: target.name, exact: true });
      const heading = inspector.getByRole("button", { name: "Playbooks", exact: true });
      await expect(heading).toBeVisible();
      if (await heading.getAttribute("aria-expanded") !== "true") await heading.press("Enter");
      const action = inspector.getByRole("button", { name: actionName, exact: true });
      await action.press("Enter");
      const form = page.getByRole("dialog", { name: "Prepare launch" });
      await expect(form.getByRole("listitem").filter({ hasText: target.name })).toBeVisible();
      await expect(form.getByText("Selected hosts: 1", { exact: true })).toBeVisible();
      await expect(form.getByRole("textbox", { name: "Name or address", exact: true })).toHaveCount(0);
      return { form, action, inspector };
    };

    const a = await open(first);
    expect(await launches()).toEqual([]);
    await expect(a.form.getByText(second.name, { exact: true })).toHaveCount(0);
    await a.form.getByRole("button", { name: "Back", exact: true }).press("Enter");
    await expect(a.form).toBeHidden();
    await expect(a.action).toBeFocused();
    await a.inspector.getByRole("button", { name: "Close", exact: true }).press("Enter");
    await expect(a.inspector).toBeHidden();

    const b = await open(second);
    expect(await launches()).toEqual([]);
    await expect(b.form.getByText(first.name, { exact: true })).toHaveCount(0);
    const preview = await clickAndWaitForResponse(page, b.form.getByRole("button", { name: "Review launch", exact: true }), "POST", MANAGED_PREVIEW_PATH);
    expect(preview.status()).toBe(200);
    const proof = await preview.json() as { launch_digest: string; targets: Array<{ target_id: string }> };
    expect(proof.targets.map(target => target.target_id)).toEqual([second.id]);
    expect(await launches()).toEqual([{ path: MANAGED_PREVIEW_PATH, body: exactLaunch(second) }]);
    const review = page.getByRole("dialog", { name: "Review launch" });
    await expect(review.getByText(second.name, { exact: true })).toBeVisible();
    await captureLayoutThemes(page, process.env.PIP804_PROOF_DIR, "host-launch-review-en-1440");
    const confirm = await clickAndWaitForResponse(page, review.getByRole("button", { name: "Launch", exact: true }), "POST", MANAGED_LAUNCH_PATH);
    expect(confirm.status()).toBe(201);
    const created = await confirm.json() as { run_group: { id: string }; runs: Array<{ id: string; target_id: string }> };
    expect(created.runs.map(run => run.target_id)).toEqual([second.id]);
    expect(await launches()).toEqual([
      { path: MANAGED_PREVIEW_PATH, body: exactLaunch(second) },
      { path: MANAGED_LAUNCH_PATH, body: { launch: exactLaunch(second), expected_launch_digest: proof.launch_digest } },
    ]);
    await expect(page.getByRole("tab", { name: /Synthetic managed check.*db-primary-01/ })).toHaveAttribute("aria-selected", "true");
    await expect.poll(() => groupReads).toContain(`/api/v1/playbooks/run-groups/${created.run_group.id}`);
    await expect(page.getByText(created.runs[0]!.id, { exact: true })).toHaveCount(0);
    await expect(page).toHaveURL(/\/connections\b/);
  });

  test("keeps the fixed host on a refused confirmation at 320px", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 650 });
    const readPosts = await observePlaybookPosts(page, { firstConfirmStatus: 403, holdFirstConfirm: true });
    await seed(page, "ru");
    const setupPosts = (await readPosts()).length;
    const groups = "/api/v1/playbooks/run-groups";
    const before = await listCollection<{ id: string }>(page, groups);
    await page.getByRole("button", { name: "Карточки", exact: true }).click();
    await page.getByRole("button", { name: `Выбрать хост ${first.name}`, exact: true }).press("Enter");
    const inspector = page.getByRole("dialog", { name: first.name, exact: true });
    await inspector.getByRole("button", { name: "Плейбуки", exact: true }).press("Enter");
    const action = inspector.getByRole("button", { name: actionName, exact: true });
    await action.press("Enter");
    const form = page.getByRole("dialog", { name: "Подготовить запуск" });
    await expect(form.getByText("Выбрано хостов: 1", { exact: true })).toBeVisible();
    expect((await readPosts()).slice(setupPosts)).toEqual([]);
    const check = form.getByRole("button", { name: "Проверить запуск", exact: true });
    await expectMobileAction(check);
    const preview = await clickAndWaitForResponse(page, check, "POST", MANAGED_PREVIEW_PATH);
    expect(preview.status()).toBe(200);
    const { launch_digest } = await preview.json() as { launch_digest: string };
    const review = page.getByRole("dialog", { name: "Проверка запуска" });
    const launch = review.getByRole("button", { name: "Запустить", exact: true });
    await expectMobileAction(launch);
    expect(await review.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    const proof = process.env.PIP804_PROOF_DIR;
    const edit = review.getByRole("button", { name: "К настройкам", exact: true });
    await expectMobileAction(edit);
    expect((await edit.boundingBox())!.y).toBe((await launch.boundingBox())!.y);
    await edit.focus();
    await page.keyboard.press("Tab");
    await expect(launch).toBeFocused();
    await captureLayoutThemes(page, proof, "host-launch-review-ru-320");
    await page.keyboard.press("Enter");
    const pending = review.getByRole("button", { name: "Отправка…", exact: true });
    await expect(pending).toBeDisabled();
    await expectMobileAction(pending);
    expect((await edit.boundingBox())!.y).toBe((await pending.boundingBox())!.y);
    await page.keyboard.press("Escape");
    await expect(review).toBeVisible();
    await captureLayoutThemes(page, proof, "host-launch-pending-ru-320");
    await page.evaluate(() => {
      const release = (window as Window & { completeDemoConfirm?: () => void }).completeDemoConfirm;
      if (!release) throw new Error("The refusal request did not reach the demo fixture");
      release();
    });
    const refusal = form.getByRole("alert").filter({ hasText: "Вам больше недоступен плейбук, среда или один из выбранных хостов." });
    await expect(refusal).toBeFocused();
    await expect(refusal).toBeInViewport({ ratio: 1 });
    await expectMobileAction(check);
    await captureLayoutThemes(page, proof, "host-launch-refusal-ru-320");
    await expect(form.getByRole("listitem").filter({ hasText: first.name })).toBeVisible();
    await expect(form.getByRole("button", { name: "Запустить", exact: true })).toHaveCount(0);
    expect((await readPosts()).slice(setupPosts)).toEqual([
      { path: MANAGED_PREVIEW_PATH, body: exactLaunch(first) },
      { path: MANAGED_LAUNCH_PATH, body: { launch: exactLaunch(first), expected_launch_digest: launch_digest } },
    ]);
    expect((await listCollection<{ id: string }>(page, groups)).map(group => group.id)).toEqual(before.map(group => group.id));
    const back = form.getByRole("button", { name: "Назад", exact: true });
    for (let step = 0; step < 12 && !(await back.evaluate(node => node === document.activeElement)); step++) {
      await page.keyboard.press("Tab");
    }
    await expect(back).toBeFocused();
    await expectMobileAction(back);
    await page.keyboard.press("Tab");
    await expect(check).toBeFocused();
    await captureLayoutThemes(page, proof, "host-launch-refusal-return-ru-320");
    await page.keyboard.press("Shift+Tab");
    await expect(back).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(form).toBeHidden();
    await expect(action).toBeFocused();
  });
});

test("confirms the saved managed playbook from its catalogue card at 320px", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 650 });
  const writes = await observePlaybookPosts(page);
  await page.goto("/playbooks/catalog?source=own&search=managed&lang=en");
  await expectRoutedPage(page);
  await page.getByRole("button", { name: /Synthetic managed check/ }).press("Enter");
  await page.getByRole("region", { name: "Synthetic managed check", exact: true })
    .getByRole("button", { name: "Prepare launch", exact: true }).press("Enter");
  const card = page.getByRole("dialog");
  const draftTitle = card.getByRole("heading", { name: "Prepare launch", exact: true });
  await expect(draftTitle).toBeFocused();
  await expect(card.getByText("Synthetic managed check", { exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: "Parameters", exact: true })).toHaveCount(0);
  expect(await writes()).toEqual([]);
  const review = card.getByRole("button", { name: "Review launch", exact: true });
  await expect(review).toBeDisabled();
  await expectMobileAction(review);
  const proof = process.env.PIP801_PROOF_DIR;
  await captureLayoutThemes(page, proof, "managed-launch-disabled-en-320");
  await card.getByRole("textbox", { name: "Name or address", exact: true }).fill("web-prod-01");
  await card.getByRole("button", { name: /^web-prod-01/i }).click();
  await expect(review).toBeEnabled();
  await expectMobileAction(review);
  await captureLayoutThemes(page, proof, "managed-launch-ready-en-320");
  const revision = new URL(page.url()).searchParams.get("prepare");
  const launch = {
    source: { kind: "template", template_id: "00000000-0000-4000-8000-000000000220", revision_id: revision },
    target_ids: ["00000000-0000-4000-8001-000000000001"],
  };
  const previewResponse = await clickAndWaitForResponse(page, review, "POST", MANAGED_PREVIEW_PATH);
  expect(previewResponse.status()).toBe(200);
  const { launch_digest } = await previewResponse.json() as { launch_digest: string };
  expect(await writes()).toEqual([{ path: MANAGED_PREVIEW_PATH, body: launch }]);
  await expect(card.getByRole("heading", { name: "Review launch", exact: true })).toBeFocused();
  await expect(card.getByText("Selected hosts: 1", { exact: true })).toBeVisible();
  const launchButton = card.getByRole("button", { name: "Launch", exact: true });
  await expectMobileAction(launchButton);
  expect(await card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await captureLayoutThemes(page, proof, "managed-launch-catalogue-en-320");
  const confirm = await clickAndWaitForResponse(page, launchButton, "POST", MANAGED_LAUNCH_PATH);
  expect(confirm.status()).toBe(201);
  expect((await writes()).at(-1)).toEqual({ path: MANAGED_LAUNCH_PATH, body: { launch, expected_launch_digest: launch_digest } });
  const result = await confirm.json() as { run_group: { id: string }; runs: Array<{ id: string }> };
  await expect(page).toHaveURL(/\/playbooks\/runs\?/);
  const params = new URL(page.url()).searchParams;
  expect(params.get("group")).toBe(result.run_group.id);
  expect(result.runs).toHaveLength(1);
  expect(params.get("run")).toBeNull();
});

for (const scenario of [
  { lang: "en", width: 320, height: 650, prepare: "Prepare launch", review: "Review launch", search: "Name or address",
    explanation: /The bundled runner is disabled/, remove: /Remove web-prod-01/ },
  { lang: "ru", width: 1440, height: 900, prepare: "Подготовить запуск", review: "Проверить запуск", search: "Имя или адрес",
    explanation: /Встроенный исполнитель выключен/, remove: /Убрать web-prod-01/ },
] as const) {
  test(`explains a disabled local runner from the shared launch flow and keeps the draft: ${scenario.lang} at ${scenario.width}px`, async ({ page }) => {
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    await page.addInitScript(({ previewPath }) => {
      const original = window.fetch.bind(window);
      let refused = false;
      window.fetch = async (input, options) => {
        const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
        const url = new URL(request.url);
        if (!refused && request.method === "POST" && url.origin === location.origin && url.pathname === previewPath) {
          refused = true;
          return Response.json(
            { code: "VALIDATION_ERROR", message: "Local runner disabled", reason_code: "endpoint_runner_disabled" },
            { status: 400 },
          );
        }
        return original(input, options);
      };
    }, { previewPath: "/api/v1/playbooks/managed-launches/preview" });
    await page.goto(`/playbooks/catalog?source=own&search=managed&lang=${scenario.lang}`);
    await expectRoutedPage(page);
    await page.getByRole("button", { name: /Synthetic managed check/ }).press("Enter");
    await page.getByRole("region", { name: "Synthetic managed check", exact: true })
      .getByRole("button", { name: scenario.prepare, exact: true }).press("Enter");
    const card = page.getByRole("dialog");
    const review = card.getByRole("button", { name: scenario.review, exact: true });
    await expect(review).toBeDisabled();
    await card.getByRole("textbox", { name: scenario.search, exact: true }).fill("web-prod-01");
    await card.getByRole("button", { name: /^web-prod-01/i }).click();
    await expect(review).toBeEnabled();

    await review.click();
    const refusal = card.getByRole("alert").filter({ hasText: scenario.explanation });
    await expect(refusal).toBeFocused();
    await expect(refusal).toBeInViewport({ ratio: 1 });
    // The refusal does not reset the draft: the chosen host and the review action survive.
    await expect(card.getByRole("button", { name: scenario.remove })).toBeVisible();
    await expect(review).toBeEnabled();
    if (scenario.width === 320) await expectMobileAction(review);
    expect(await card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await captureLayoutThemes(page, process.env.PIP814_PROOF_DIR, `runner-disabled-${scenario.lang}-${scenario.width}`);
  });
}

for (const copy of [
  { lang: "en", width: 1440, schedule: "Schedule", back: "Back", job: "Job", name: "Name", timezone: "Timezone",
    mode: "Target selection", fixed: "Fixed snapshot", dynamic: "Dynamic selector", set: "Snapshot target set",
    save: "Save", refresh: "Refresh", history: "Runs for", filtered: "Runs from this schedule only",
    fixedHelp: "The host list is frozen", dynamicHelp: "The composition is recomputed", refusal: "after the owner lost launch permission",
    next: "Next run", owner: "Owner",
  },
  { lang: "ru", width: 320, schedule: "Запланировать", back: "Назад", job: "Задание", name: "Имя", timezone: "Часовой пояс",
    mode: "Выбор целей", fixed: "Фиксированный снимок", dynamic: "Динамический селектор", set: "Набор для снимка",
    save: "Сохранить", refresh: "Обновить", history: "Запуски:", filtered: "Только запуски этого расписания",
    fixedHelp: "Расписание использует сохранённый список хостов", dynamicHelp: "При каждом запуске Piping отбирает хосты по сохранённым правилам", refusal: "после отзыва права запуска",
    next: "Следующий запуск", owner: "Владелец",
  },
] as const) {
  test(`schedules the addressed catalogue job and opens its exact Run: ${copy.lang}`, async ({ page }) => {
    test.setTimeout(60_000);
    await page.setViewportSize({ width: copy.width, height: 900 });
    const writes = await observePlaybookPosts(page);
    const path = "/api/v1/playbooks/schedules";
    const group = "00000000-0000-4000-8000-000000000198";
    const scheduleName = "Synthetic scheduled check";
    await page.goto(`/playbooks/catalog?source=own&search=managed&lang=${copy.lang}`);
    await expectRoutedPage(page);
    const result = await apiRequest(page, "GET", `/api/v1/playbooks/run-groups/${group}`);
    const sample = await result.json() as { run_group: { id: string }; runs: Array<{ id: string; target_name: string }> };
    const child = sample.runs[0]!;
    // The demo doesn't fire schedules. Project one synthetic occurrence and
    // keep the unfiltered history unchanged, so a missing filter fails the test.
    await page.evaluate(({ path, sample }) => {
      const original = window.fetch.bind(window);
      let scheduleId: string | null = null;
      window.fetch = async (input, options) => {
        const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
        const url = new URL(request.url);
        if (url.origin !== location.origin) return original(input, options);
        if (request.method === "GET" && scheduleId && url.pathname === `/api/v1/playbooks/run-groups/${sample.run_group.id}`) {
          return Response.json({ ...sample, run_group: { ...sample.run_group, schedule_id: scheduleId, trigger_kind: "schedule" } });
        }
        if (request.method === "GET" && scheduleId && url.pathname === "/api/v1/playbooks/run-groups" && url.searchParams.get("schedule_id") === scheduleId) {
          return Response.json({ items: [{ ...sample.run_group, template_name: "Synthetic demo run", schedule_id: scheduleId, trigger_kind: "schedule" }],
            total: 1, limit: 100, offset: 0 });
        }
        const response = await original(input, options);
        if (request.method === "POST" && url.pathname === path && response.status === 201) {
          const created = await response.clone().json() as { id: string };
          scheduleId = created.id;
        }
        if (request.method === "GET" && url.pathname === path && scheduleId && response.ok) {
          const list = await response.json() as { items: Array<{ id: string }> };
          return Response.json({ ...list, items: list.items.map(row => row.id === scheduleId
            ? { ...row, next_run_at: "2030-07-01T01:00:00Z", last_run_at: "2030-06-30T01:00:00Z" } : row) });
        }
        return response;
      };
    }, { path, sample });

    await page.getByRole("button", { name: /Synthetic managed check/ }).press("Enter");
    const card = page.getByRole("region", { name: "Synthetic managed check", exact: true });
    const cardTitle = card.getByRole("heading", { name: "Synthetic managed check" });
    const returnUrl = page.url();
    const scheduleLink = card.getByRole("link", { name: copy.schedule, exact: true });
    await scheduleLink.press("Enter");
    const job = page.getByRole("textbox", { name: copy.job, exact: true });
    await expect(job).toHaveValue("Synthetic managed check");
    await expect(job).toHaveAttribute("readonly");
    expect(await writes()).toEqual([]);
    await page.getByRole("button", { name: copy.back, exact: true }).press("Enter");
    await expect(page).toHaveURL(returnUrl);
    await expect(cardTitle).toBeFocused();
    await scheduleLink.press("Enter");
    await expect(job).toHaveValue("Synthetic managed check");

    await selectOption(page, copy.mode, copy.dynamic);
    await expect(page.getByText(new RegExp(copy.dynamicHelp))).toBeVisible();
    await selectOption(page, copy.mode, copy.fixed);
    await expect(page.getByText(new RegExp(copy.fixedHelp))).toBeVisible();
    await page.getByRole("combobox", { name: copy.set, exact: true }).press("Enter");
    await page.getByRole("option", { name: /Synthetic demo targets/ }).click();
    await page.getByRole("textbox", { name: copy.name, exact: true }).fill(scheduleName);
    await page.getByRole("textbox", { name: copy.timezone, exact: true }).fill("Europe/Paris");
    await expect(page.getByText(/(?:Hosts in snapshot|Хостов в снимке): 1/)).toBeVisible();
    await expectRoutedPage(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureLayoutThemes(page, process.env.PIP805_PROOF_DIR, `schedule-editor-${copy.lang}-${copy.width}`);
    const created = await clickAndWaitForResponse(page, page.getByRole("button", { name: copy.save, exact: true }), "POST", path);
    expect(created.status()).toBe(201);
    const saved = await created.json() as { id: string };
    const posts = await writes();
    expect(posts.filter(post => post.path !== "/api/v1/playbooks/target-sets/preview")).toEqual([{ path, body: expect.objectContaining({
      name: scheduleName, enabled: true, timezone: "Europe/Paris", cron_expression: "0 3 * * *",
      template_id: "00000000-0000-4000-8000-000000000220",
      targets: { kind: "fixed", target_set_id: "00000000-0000-4000-8000-000000000201",
        targets: [
          expect.objectContaining({ target_id: "00000000-0000-4000-8001-000000000001" }),
        ] },
    }) }]);
    const row = page.getByRole("row").filter({ hasText: scheduleName });
    await expect(row.getByRole("cell").filter({ hasText: "Europe/Paris" }).last()).toBeVisible();
    await expect(row.getByText(new RegExp(`${copy.next}:.+0?3:00`))).toBeVisible();
    const history = row.getByRole("link", { name: `${copy.history} ${scheduleName}` });
    const scheduleList = page.url();
    await history.press("Enter");
    await expect(page.getByText(copy.filtered, { exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("schedule")).toBe(saved.id);
    const resultRow = page.getByRole("button").filter({ hasText: /Demo run|Демо-запуск/i });
    await expect(resultRow).toBeVisible();
    await resultRow.press("Enter");
    const run = page.getByRole("link", { name: child.target_name, exact: true });
    await run.press("Enter");
    const resultUrl = new URL(page.url());
    expect(resultUrl.searchParams.get("schedule")).toBe(saved.id);
    expect(resultUrl.searchParams.get("group")).toBe(group);
    expect(resultUrl.searchParams.get("run")).toBe(child.id);
    await expect(page.getByRole("region", { name: copy.lang === "en" ? "Run detail" : "Детали запуска", exact: true }).getByText(child.target_name, { exact: true })).toBeVisible();
    await captureLayoutThemes(page, process.env.PIP805_PROOF_DIR, `schedule-result-${copy.lang}-${copy.width}`);

    await apiRequest(page, "PATCH", `${path}/${saved.id}`, { data: {
      enabled: false, metadata: { owner_migration_paused: true, owner_migration_pause_reason: "owner_access_revoked" },
    } });
    await page.goBack();
    await page.goBack();
    await page.goBack();
    await expect(page).toHaveURL(scheduleList);
    await page.getByRole("button", { name: copy.refresh, exact: true }).press("Enter");
    await expect(row.getByRole("status")).toContainText(copy.refusal);
    await expect(page.getByText("Synthetic demo schedule", { exact: true })).toHaveCount(0);
    if (copy.width > 320) await expect(row.getByRole("cell").filter({ hasText: "Europe/Paris" }).last()).toBeInViewport({ ratio: 1 });
    await expectRoutedPage(page);
    await captureLayoutThemes(page, process.env.PIP805_PROOF_DIR, `schedule-paused-${copy.lang}-${copy.width}`);
  });
}

for (const copy of [
  { lang: "en", width: 1440, partial: "Partial failure", waiting: "Pending", success: "Succeeded",
    blocked: "Not dispatched", reason: "did not have the required permissions", denied: "This target's result is unavailable.",
    groupLog: "Group log", refresh: "Refresh" },
  { lang: "ru", width: 320, partial: "Частичный сбой", waiting: "Ожидание", success: "Успешно",
    blocked: "Не передан исполнителю", reason: "не было нужных прав", denied: "Результат по этой цели недоступен.",
    groupLog: "Журнал группы", refresh: "Обновить" },
] as const) {
  test(`reads one exact target result without journal fallback: ${copy.lang}`, async ({ page }) => {
    await page.setViewportSize({ width: copy.width, height: 900 });
    const group = "00000000-0000-4000-8000-000000000198";
    const runGroupPath = `/api/v1/playbooks/run-groups/${group}`;
    await page.goto(`/playbooks/runs?lang=${copy.lang}`);
    await expectRoutedPage(page);
    const source = await apiRequest(page, "GET", runGroupPath);
    expect(source.status()).toBe(200);
    const sample = await source.json() as components["schemas"]["PlaybookRunGroupDetail"];
    const failed = { ...sample.runs[0]!, hostname: "result-host-one", target_name: "result-host-one", status: "failed" as const, exit_code: 3, error_message: "private setup diagnostic" };
    const sibling = { ...failed, id: "00000000-0000-4000-8000-000000000204", hostname: "result-host-two", target_name: "result-host-two", status: "succeeded" as const, exit_code: 0 };
    await page.addInitScript(({ runGroupPath, sample, failed, sibling }) => {
      const state = { phase: sessionStorage.getItem("resultPhase") ?? "queued", reads: [] as string[] };
      Object.assign(window, { resultFixture: state });
      const original = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
        const path = new URL(request.url).pathname;
        if (request.method !== "GET") return original(input, options);
        if (path === runGroupPath || path === "/api/v1/playbooks/run-groups") {
          const blocked = state.phase === "notDispatched";
          const failedGroup = blocked || state.phase === "partial";
          const result = {
            run_group: { ...sample.run_group, status: failedGroup ? "failed" : state.phase, total_runs: 2,
              succeeded_runs: state.phase === "succeeded" ? 2 : state.phase === "partial" ? 1 : 0,
              failed_runs: blocked ? 2 : state.phase === "partial" ? 1 : 0,
              dispatch_id: blocked || state.phase === "queued" ? null : sample.run_group.id,
              dispatch_attempt: blocked || state.phase === "queued" ? 0 : 1,
              metadata: {},
            },
            pre_dispatch_refusal: blocked ? "access_denied" : undefined,
            runs: [failed, sibling].map(run => state.phase === "partial" ? run : { ...run, status: blocked ? "failed" : state.phase }),
          };
          if (path === runGroupPath) return Response.json(result);
          return Response.json({ items: [result.run_group], total: 1, limit: 100, offset: 0 });
        }
        if (path.startsWith(`${runGroupPath}/`)) {
          state.reads.push(path);
          if (path.endsWith("/events")) return Response.json({ items: [], total: 0, limit: 500, offset: 0 });
        }
        const allowed = `/api/v1/playbooks/runs/${failed.id}`;
        const refused = `/api/v1/playbooks/runs/${sibling.id}`;
        if (path.startsWith(allowed) || path.startsWith(refused)) state.reads.push(path);
        if (path === refused) return Response.json({ code: "403", message: "private diagnostic" }, { status: 403 });
        if (path === allowed) return Response.json(failed);
        if (path === `${allowed}/events`) return Response.json({
          items: [{ id: "one", run_id: failed.id, run_group_id: sample.run_group.id, event_sequence: 1,
            event_kind: "stderr", event_type: "console_line", message: "Synthetic service did not start", payload: {}, created_at: failed.queued_at }],
          total: 1, limit: 500, offset: 0,
        });
        if (path === `${allowed}/artifacts`) return Response.json({ items: [], total: 0, limit: 50, offset: 0 });
        return original(input, options);
      };
    }, { runGroupPath, sample, failed, sibling });

    await page.goto(`/playbooks/runs?${new URLSearchParams({ group, name: "Synthetic check", lang: copy.lang })}`);
    const result = page.getByRole("region", { name: copy.lang === "en" ? "Run detail" : "Детали запуска", exact: true });
    const phase = async (phase: string, label: string) => {
      await page.evaluate(value => {
        sessionStorage.setItem("resultPhase", value);
      }, phase);
      await page.reload();
      await expect(result.getByText(label, { exact: true }).first()).toBeVisible();
    };
    await expect(result.getByText(copy.waiting, { exact: true })).toBeVisible();
    await phase("succeeded", copy.success);
    await phase("partial", copy.partial);
    const targets = result.getByRole("button", { name: copy.lang === "en" ? "2 targets" : "2 цели", exact: true });
    await targets.click();
    const links = {
      allowed: result.getByRole("link", { name: failed.target_name, exact: true }),
      denied: result.getByRole("link", { name: sibling.target_name, exact: true }),
    };
    await links.allowed.press("Enter");
    const output = result.getByText("Synthetic service did not start", { exact: true });
    await expect(output).toBeVisible();
    await result.getByRole("button", { name: copy.lang === "en" ? "Run details" : "Сведения о запуске", exact: true }).click();
    await expect(result.getByText(failed.id, { exact: true })).toBeVisible();
    expect(new URL(page.url()).searchParams.get("run")).toBe(failed.id);
    await expect(result.getByText("private setup diagnostic")).toHaveCount(0);
    await expectRoutedPage(page);
    await output.scrollIntoViewIfNeeded();
    await expect(output).toBeInViewport({ ratio: 1 });
    const end = result.getByTestId("run-output-end-marker");
    await expect(end).toBeVisible();
    expect(await end.evaluate(el => el.getBoundingClientRect().bottom))
      .toBeLessThanOrEqual(await targets.evaluate(el => el.getBoundingClientRect().top));
    await expect(result.getByRole("button", { name: /Scroll to bottom|К концу вывода/ })).toHaveCount(0);
    await captureLayoutThemes(page, process.env.PIP806_PROOF_DIR, `run-result-${copy.lang}-${copy.width}`);

    await page.evaluate(() => { (window as Window & { resultFixture?: { reads: string[] } }).resultFixture!.reads.length = 0; });
    await links.denied.press("Enter");
    await expect(result.getByText(copy.denied, { exact: true })).toBeVisible();
    await expect(result.getByText("Synthetic service did not start")).toHaveCount(0);
    const reads = await page.evaluate(() => (window as Window & { resultFixture?: { reads: string[] } }).resultFixture!.reads);
    expect(reads).toEqual([`/api/v1/playbooks/runs/${sibling.id}`]);
    await result.getByRole("link", { name: copy.groupLog, exact: true }).press("Enter");
    await phase("notDispatched", copy.blocked);
    await expect(result.getByRole("status")).toContainText(copy.reason);
    await captureLayoutThemes(page, process.env.PIP806_PROOF_DIR, `run-refusal-${copy.lang}-${copy.width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

for (const copy of [
  { lang: "en", width: 1440, action: "Prepare repeat", heading: "Repeat launch", review: "Review launch", launch: "Launch",
    omitted: "Unavailable targets left out: 1.", remove: "Remove web-prod-01", missingRevision: false },
  { lang: "ru", width: 320, action: "Подготовить повтор", heading: "Повтор запуска", review: "Проверить запуск", launch: "Запустить",
    omitted: "Не добавлены недоступные цели: 1.", remove: "Убрать web-prod-01", missingRevision: true },
] as const) {
  test(`prepares an editable repeat without reusing an unavailable revision: ${copy.lang}`, async ({ page }) => {
    await page.setViewportSize({ width: copy.width, height: copy.width === 320 ? 650 : 900 });
    const group = "00000000-0000-4000-8000-000000000198";
    const groupPath = `/api/v1/playbooks/run-groups/${group}`;
    const path = `/api/v1/playbooks/projects/00000000-0000-4000-8000-000000000196`;
    const trace = `/playbooks/runs?${new URLSearchParams({ group, name: "Synthetic previous run", lang: copy.lang })}`;
    await page.goto(trace);
    await expectRoutedPage(page);
    const previous = await (await apiRequest(page, "GET", groupPath)).json() as components["schemas"]["PlaybookRunGroupDetail"];
    const project = await (await apiRequest(page, "GET", path)).json() as components["schemas"]["Project"];
    const schema = { kind: "inline", schema: {
      type: "object", properties: { message: { type: "string", title: "Message" } },
      required: ["message"], additionalProperties: false,
    } } as const;
    const source = {
      kind: "project", project_id: project.id, revision_id: project.current_revision_id!,
      playbook_path: "site.yml", execution_environment_id: previous.run_group.launch_spec.execution_environment_id,
      vars_schema: schema,
    } as const;
    const unavailableRevision = "00000000-0000-4000-8000-000000000999";
    const target = { target_id: "00000000-0000-4000-8001-000000000001", source_id: "00000000-0000-4000-8001-000000000001", source_kind: "device", name: "web-prod-01" };
    const failed = {
      ...previous,
      run_group: { ...previous.run_group, template_id: null, status: "failed", failed_runs: 1, succeeded_runs: 0,
        launch_spec: { ...previous.run_group.launch_spec, template_id: null, project_id: project.id,
          revision_id: copy.missingRevision ? unavailableRevision : source.revision_id,
          inventory: { kind: "managed", target_set_id: null } } },
      runs: previous.runs.map(run => ({ ...run, status: "failed" })),
    };
    await page.addInitScript(({ groupPath, failed, draft, currentProject }) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, options) => {
        const request = input instanceof Request ? input : new Request(new URL(input, location.origin), options);
        const requestPath = new URL(request.url).pathname;
        if (request.method === "GET" && requestPath === groupPath) return Response.json(failed);
        if (request.method === "GET" && requestPath === `${groupPath}/repeat-draft`) return Response.json(draft);
        if (request.method === "GET" && currentProject && requestPath === currentProject.path) return Response.json(currentProject.body);
        return original(input, options);
      };
    }, { groupPath, failed, currentProject: copy.missingRevision ? null
      : { path, body: { ...project, current_revision_id: unavailableRevision } }, draft: {
      source: copy.missingRevision ? null : source, targets: [target], omitted_targets: 1,
      blocked_reason: copy.missingRevision ? "revision_unavailable" : null,
      extra_vars: copy.missingRevision ? {} : { message: "Previous launch" },
    } });
    const writes = await observePlaybookPosts(page);
    await page.goto(trace);
    const action = page.getByRole("button", { name: copy.action, exact: true });
    await action.press("Enter");
    const dialog = page.getByRole("dialog");
    const title = dialog.getByRole("heading", { name: copy.heading, exact: true });
    await expect(title).toBeVisible();
    await expect(dialog.getByText(copy.omitted, { exact: true })).toBeVisible();
    if (!copy.missingRevision) {
      await expect(dialog.getByText(source.revision_id, { exact: true })).toHaveCount(0);
      await dialog.getByRole("button", { name: "Choose another playbook or version" }).press("Enter");
      await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toBeVisible();
      await expect(dialog.getByRole("button", { name: copy.review, exact: true })).toBeDisabled();
    }
    expect(await writes()).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(action).toBeFocused();
    await action.press("Enter");
    await expect(dialog.getByRole("button", { name: copy.remove, exact: true })).toBeVisible();
    const review = dialog.getByRole("button", { name: copy.review, exact: true });
    const launch = dialog.getByRole("button", { name: copy.launch, exact: true });
    await expect(launch).toHaveCount(0);

    const edited = { message: "Edited repeat" };
    if (copy.missingRevision) {
      await expect(title).toBeFocused();
      await expect(dialog.getByText("Прошлая ревизия недоступна для запуска. Выберите версию.", { exact: true })).toBeInViewport({ ratio: 1 });
      await expect(review).toBeDisabled();
      await expectMobileAction(review);
      expect(await writes()).toEqual([]);
      await captureLayoutThemes(page, process.env.PIP807_PROOF_DIR, "repeat-revision-unavailable-ru-320");
      const body = dialog.getByRole("region", { name: "Сведения о запуске" });
      await page.keyboard.press("Tab");
      await expect(body).toBeFocused();
      await selectOption(dialog, "Проект", project.name);
      await selectOption(dialog, "Путь к файлу плейбука", "site.yml");
      await expect(dialog.getByRole("combobox", { name: "Среды выполнения", exact: true })).toHaveCount(0);
      await expect(dialog.getByText("Packaged Ansible", { exact: true })).toBeVisible();
      await expectMobileAction(review);
      await captureLayoutThemes(page, process.env.PIP807_PROOF_DIR, "repeat-ready-ru-320");
    } else {
      const message = dialog.getByRole("textbox", { name: "Message (Required)", exact: true });
      await expect(message).toHaveValue("Previous launch");
      await message.fill(edited.message);
    }

    await expect(dialog.getByText(source.revision_id, { exact: true })).toHaveCount(0);
    await expect(review).toBeEnabled();
    expect(await writes()).toEqual([]);
    const { vars_schema: varsSchema, ...selection } = source;
    const defaultEnvironmentId = copy.missingRevision
      ? (await (await apiRequest(page, "GET", "/api/v1/playbooks/execution-environments/default")).json() as { id: string }).id
      : null;
    const expected = {
      source: copy.missingRevision
        ? { ...selection, execution_environment_id: defaultEnvironmentId! }
        : { ...selection, vars_schema: varsSchema },
      target_ids: [target.target_id],
      ...(!copy.missingRevision && { overrides: { extra_vars: edited } }),
    };
    const preview = await clickAndWaitForResponse(page, review, "POST", MANAGED_PREVIEW_PATH);
    expect(preview.status()).toBe(200);
    const { launch_digest } = await preview.json() as { launch_digest: string };
    expect(await writes()).toEqual([{ path: MANAGED_PREVIEW_PATH, body: expected }]);
    if (copy.width === 320) await expectMobileAction(launch);
    else await expect(launch).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await captureLayoutThemes(page, process.env.PIP807_PROOF_DIR, `repeat-review-${copy.lang}-${copy.width}`);
    await captureLayoutThemes(page, process.env.PIP814_PROOF_DIR, `one-off-default-${copy.lang}-${copy.width}`);
    const confirm = await clickAndWaitForResponse(page, launch, "POST", MANAGED_LAUNCH_PATH);
    expect(confirm.status()).toBe(201);
    const result = await confirm.json() as components["schemas"]["PlaybookRunGroupCreated"];
    expect((await writes()).at(-1)).toEqual({ path: MANAGED_LAUNCH_PATH, body: { launch: expected, expected_launch_digest: launch_digest } });
    expect(result.run_group.id).not.toBe(group);
    expect(result.runs).toHaveLength(1);
    await expect(page).toHaveURL(url => url.searchParams.get("group") === result.run_group.id && !url.searchParams.has("run"));
    expect(await (await apiRequest(page, "GET", groupPath)).json()).toEqual(failed);
  });
}

test.describe("inventory managed launch", () => {
  test("prepares a managed launch for the checked inventory host and confirms the reviewed selection", async ({ page }) => {
    test.setTimeout(45_000);
    await page.setViewportSize({ width: 1440, height: 900 });
    const writes = await observePlaybookPosts(page);
    const proof = process.env.PIP801_PROOF_DIR;
    await page.goto("/inventory/resources?entity=Devices&lang=en");
    await expectRoutedPage(page);
    const targetId = await checkHostRow(page, "web-prod-01");
    const launcher = page.getByRole("button", { name: "Prepare launch", exact: true });
    await launcher.focus();
    await launcher.press("Enter");
    const card = page.getByRole("dialog");
    await expect(card.getByRole("heading", { name: "Prepare launch", exact: true })).toBeVisible();
    await card.getByRole("button", { name: "Back", exact: true }).click();
    await expect(card).toBeHidden();
    await expect(launcher).toBeFocused();
    await expect(page.getByRole("checkbox", { name: "Select row web-prod-01", exact: true })).toBeChecked();
    await launcher.press("Enter");
    expect(await writes()).toEqual([]);
    await expect(card.getByRole("combobox", { name: "Launch from", exact: true })).toContainText("Project, one-off");
    const review = card.getByRole("button", { name: "Review launch", exact: true });
    await expect(review).toBeDisabled();
    await expect(card.getByText("1 selected", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Remove web-prod-01", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Launch", exact: true })).toHaveCount(0);

    const defaultResponse = page.waitForResponse(response =>
      new URL(response.url()).pathname === "/api/v1/playbooks/execution-environments/default"
      && response.request().method() === "GET");
    await selectOption(card, "Project", "Synthetic demo project");
    expect((await defaultResponse).status()).toBe(200);
    await selectOption(card, "Playbook file path", "site.yml");
    // The installation default is used without any image choice; the picker is
    // only a deliberate override.
    await expect(card.getByRole("combobox", { name: "Execution Environments", exact: true })).toHaveCount(0);
    await expect(card.getByText("Packaged Ansible", { exact: true })).toBeVisible();
    await expect(card.getByText("Installation default", { exact: true })).toBeVisible();
    await expect(review).toBeEnabled();
    await captureLayoutThemes(page, proof, "managed-launch-draft-en-1440");
    await captureLayoutThemes(page, process.env.PIP814_PROOF_DIR, "one-off-default-en-1440");

    const projects = await listCollection<{
      id: string; name: string; current_revision_id: string | null; source: { kind: string };
    }>(page, "/api/v1/playbooks/projects");
    const project = projects.find((item) => item.name === "Synthetic demo project");
    expect(project?.source.kind).toBe("editable");
    expect(project?.current_revision_id).toMatch(/^[0-9a-f-]{36}$/);
    const defaultEnvironment = await (await apiRequest(
      page, "GET", "/api/v1/playbooks/execution-environments/default",
    )).json() as { id: string; name: string; enabled: boolean; metadata: Record<string, unknown> };
    expect(defaultEnvironment.name).toBe("Packaged Ansible");
    expect(defaultEnvironment.enabled).toBe(true);
    expect(defaultEnvironment.metadata).toMatchObject({ system: true, owner: "packaged_runner" });
    const expectedLaunch = {
      source: {
        kind: "project",
        project_id: project!.id,
        revision_id: project!.current_revision_id,
        playbook_path: "site.yml",
        execution_environment_id: defaultEnvironment.id,
      },
      target_ids: [targetId],
    };

    const previewResponse = await clickAndWaitForResponse(page, review, "POST", MANAGED_PREVIEW_PATH);
    expect(previewResponse.status()).toBe(200);
    const preview = await previewResponse.json() as {
      launch_digest: string; revision_id: string; image_digest: string; playbook_paths: string[];
      targets: Array<{ target_id: string | null; hostname: string }>;
    };
    expect(preview.targets.map((target) => target.target_id)).toEqual([targetId]);
    expect(preview.targets.map((target) => target.hostname)).toEqual(["web-prod-01"]);
    expect(preview.revision_id).toBe(project!.current_revision_id);
    expect(preview.playbook_paths).toEqual(["site.yml"]);
    expect(await writes()).toEqual([{ path: MANAGED_PREVIEW_PATH, body: expectedLaunch }]);

    await expect(card.getByRole("heading", { name: "Review launch", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Review launch", exact: true })).toHaveCount(0);
    await expect(card.getByText("Selected hosts: 1", { exact: true })).toBeVisible();
    await expect(card.getByText("web-prod-01", { exact: true })).toBeVisible();
    await expect(card.getByText(preview.image_digest, { exact: true })).toHaveCount(0);
    await expect(card.getByRole("definition").filter({ hasText: /^site\.yml$/ })).toBeVisible();
    await captureLayoutThemes(page, proof, "managed-launch-review-en-1440");

    await card.getByRole("button", { name: "Edit settings", exact: true }).click();
    await expect(review).toBeEnabled();
    await expect(card.getByText("1 selected", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Remove web-prod-01", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Launch", exact: true })).toHaveCount(0);
    expect(await writes()).toEqual([{ path: MANAGED_PREVIEW_PATH, body: expectedLaunch }]);

    const secondPreview = await clickAndWaitForResponse(page, review, "POST", MANAGED_PREVIEW_PATH);
    const digest = (await secondPreview.json() as { launch_digest: string }).launch_digest;
    expect(digest).toBeTruthy();
    const confirmResponse = await clickAndWaitForResponse(
      page, card.getByRole("button", { name: "Launch", exact: true }), "POST", MANAGED_LAUNCH_PATH,
    );
    expect(confirmResponse.status()).toBe(201);
    const created = await confirmResponse.json() as { run_group: { id: string }; runs: Array<{ id: string }> };
    expect(await writes()).toEqual([
      { path: MANAGED_PREVIEW_PATH, body: expectedLaunch },
      { path: MANAGED_PREVIEW_PATH, body: expectedLaunch },
      { path: MANAGED_LAUNCH_PATH, body: { launch: expectedLaunch, expected_launch_digest: digest } },
    ]);

    await expect(page).toHaveURL(/\/playbooks\/runs\?/);
    const runs = new URL(page.url());
    expect(runs.pathname).toBe("/playbooks/runs");
    expect(runs.searchParams.get("group")).toBe(created.run_group.id);
    expect(runs.searchParams.get("run")).toBeNull();
    await expectRoutedPage(page);
    await captureLayoutThemes(page, proof, "managed-launch-runs-en-1440");
  });

  test("keeps hosts from two pages and edited parameters after a refused confirm at 390px in RU", async ({ page }) => {
    test.setTimeout(45_000);
    await page.setViewportSize({ width: 390, height: 844 });
    const writes = await observePlaybookPosts(page, { firstConfirmStatus: 409, paginateHosts: true });
    const proof = process.env.PIP801_PROOF_DIR;
    await page.goto("/inventory/resources?entity=Devices&lang=ru");
    await expectRoutedPage(page);
    const checkedId = await checkHostRow(page, "web-prod-01");
    await page.getByRole("button", { name: "Подготовить запуск", exact: true }).click();

    const card = page.getByRole("dialog");
    await expect(card.getByRole("heading", { name: "Подготовить запуск", exact: true })).toBeVisible();
    expect(await writes()).toEqual([]);
    const review = card.getByRole("button", { name: "Проверить запуск", exact: true });
    await expect(review).toBeDisabled();
    await expect(card.getByText("Выбрано: 1", { exact: true })).toBeVisible();
    await expect(card.getByRole("combobox", { name: "Запуск из", exact: true })).toContainText("Проект, разовый запуск");

    await card.getByRole("button", { name: "Перейти на страницу 2", exact: true }).click();
    const pickerRow = card.getByRole("button", { name: /^fra-db-01/ });
    await expect(pickerRow).toBeVisible();
    await pickerRow.click();
    await expect(card.getByText("Выбрано: 2", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Убрать web-prod-01", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Убрать fra-db-01", exact: true })).toBeVisible();

    await selectOption(card, "Проект", "Synthetic demo project");
    await selectOption(card, "Путь к файлу плейбука", "site.yml");
    await expect(card.getByRole("combobox", { name: "Среды выполнения", exact: true })).toHaveCount(0);
    await expect(card.getByText("Packaged Ansible", { exact: true })).toBeVisible();
    const parameterTrigger = card.getByRole("button", { name: "Параметры", exact: true });
    await parameterTrigger.press("Enter");
    const editor = card.getByRole("region", { name: "Параметры", exact: true });
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("heading", { name: "Параметры", exact: true })).toHaveCount(0);
    await editor.getByRole("button", { name: "JSON", exact: true }).click();
    const parameters = card.getByRole("textbox", { name: "Параметры JSON", exact: true });
    await parameters.fill('{"message":');
    await expect(parameters).toHaveAccessibleDescription(/Введите объект JSON/);
    await expect(review).toBeDisabled();
    await parameters.press("Escape");
    const discard = page.getByRole("alertdialog");
    await expect(discard).toBeVisible();
    await discard.getByRole("button", { name: "Продолжить редактирование" }).press("Enter");
    await expect(parameters).toBeFocused();
    await expect(parameters).toHaveValue('{"message":');
    await expect(card.getByRole("combobox", { name: "Запуск из", exact: true })).toBeDisabled();
    await expect(editor.getByRole("button", { name: "YAML" })).toBeDisabled();
    await captureLayoutThemes(page, proof, "incomplete-parameters-ru-390");
    await parameters.fill('{"message":"Проверка выбранных хостов"}');
    await expect(card.getByRole("combobox", { name: "Запуск из", exact: true })).toBeEnabled();
    await expect(review).toBeEnabled();
    await page.setViewportSize({ width: 320, height: 650 });
    await parameters.scrollIntoViewIfNeeded();
    await expectMobileAction(review);
    await captureLayoutThemes(page, proof, "freeform-parameters-ru-320");
    await page.setViewportSize({ width: 390, height: 844 });
    await captureLayoutThemes(page, proof, "managed-launch-draft-ru-390");

    const targets = await listCollection<{ id: string; name: string }>(
      page, "/api/v1/connections/targets", { search: "fra-db-01" },
    );
    const added = targets.find((target) => target.name === "fra-db-01");
    expect(added?.id).toMatch(/^[0-9a-f-]{36}$/);
    const projects = await listCollection<{
      id: string; name: string; current_revision_id: string | null;
    }>(page, "/api/v1/playbooks/projects");
    const project = projects.find((item) => item.name === "Synthetic demo project");
    expect(project?.current_revision_id).toMatch(/^[0-9a-f-]{36}$/);
    const environment = await (await apiRequest(
      page, "GET", "/api/v1/playbooks/execution-environments/default",
    )).json() as { id: string; name: string };
    expect(environment.name).toBe("Packaged Ansible");
    expect(environment.id).toMatch(/^[0-9a-f-]{36}$/);
    const expectedLaunch = {
      source: {
        kind: "project",
        project_id: project!.id,
        revision_id: project!.current_revision_id,
        playbook_path: "site.yml",
        execution_environment_id: environment.id,
      },
      target_ids: [checkedId, added!.id],
      overrides: { extra_vars: { message: "Проверка выбранных хостов" } },
    };

    const reviewTitle = card.getByRole("heading", { name: "Проверка запуска", exact: true });
    const firstPreview = await clickAndWaitForResponse(page, review, "POST", MANAGED_PREVIEW_PATH);
    expect(firstPreview.status()).toBe(200);
    const firstDigest = (await firstPreview.json() as { launch_digest: string }).launch_digest;
    expect(firstDigest).toBeTruthy();
    expect(await writes()).toEqual([{ path: MANAGED_PREVIEW_PATH, body: expectedLaunch }]);
    await expect(reviewTitle).toBeVisible();
    await expect(card.getByText("Выбрано хостов: 2", { exact: true })).toBeVisible();
    await expect(card.getByRole("definition").filter({ hasText: /Проверка выбранных хостов/ })).toBeVisible();
    expect(await card.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await expect(card.getByRole("button", { name: "Запустить", exact: true })).toBeEnabled();
    await captureLayoutThemes(page, proof, "managed-launch-review-ru-390");

    await card.getByRole("button", { name: "Запустить", exact: true }).click();
    await expect(card.getByRole("alert")).toHaveText("Ревизия, настройки или список хостов изменились. Проверьте ввод перед повтором.");
    await expect(card.getByRole("heading", { name: "Подготовить запуск", exact: true })).toBeVisible();
    await expect(card.getByText("Выбрано: 2", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Убрать web-prod-01", exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Убрать fra-db-01", exact: true })).toBeVisible();
    await expect(parameters).toHaveValue(/Проверка выбранных хостов/);
    await expect(card.getByRole("button", { name: "Запустить", exact: true })).toHaveCount(0);
    await expect(review).toBeEnabled();

    const refused = { path: MANAGED_LAUNCH_PATH, body: { launch: expectedLaunch, expected_launch_digest: firstDigest } };
    expect((await writes()).at(-1)).toEqual(refused);

    const secondPreview = await clickAndWaitForResponse(page, review, "POST", MANAGED_PREVIEW_PATH);
    const secondDigest = (await secondPreview.json() as { launch_digest: string }).launch_digest;
    const confirmResponse = await clickAndWaitForResponse(
      page, card.getByRole("button", { name: "Запустить", exact: true }), "POST", MANAGED_LAUNCH_PATH,
    );
    expect(confirmResponse.status()).toBe(201);
    const created = await confirmResponse.json() as { run_group: { id: string }; runs: Array<{ id: string }> };
    expect(await writes()).toEqual([
      { path: MANAGED_PREVIEW_PATH, body: expectedLaunch },
      refused,
      { path: MANAGED_PREVIEW_PATH, body: expectedLaunch },
      { path: MANAGED_LAUNCH_PATH, body: { launch: expectedLaunch, expected_launch_digest: secondDigest } },
    ]);

    await expect(page).toHaveURL(/\/playbooks\/runs\?/);
    const runs = new URL(page.url());
    expect(runs.pathname).toBe("/playbooks/runs");
    expect(runs.searchParams.get("group")).toBe(created.run_group.id);
    expect(runs.searchParams.get("run")).toBe(created.runs.length === 1 ? created.runs[0]!.id : null);
    await expectRoutedPage(page);
  });
});

test("keeps list navigation in playbook settings and only creation in the custom catalog", async ({ page }) => {
  const proof = process.env.PIP814_PROOF_DIR;
  for (const scenario of [
    { lang: "en", width: 1440, height: 900, sections: "Playbook sections", tabs: ["Catalog", "Schedules", "History", "Settings"],
      own: "Custom", create: "Create", setup: "Settings sections", projects: "Projects", jobs: "Jobs", principals: "Service principals" },
    { lang: "ru", width: 320, height: 800, sections: "Разделы плейбуков", tabs: ["Каталог", "Расписания", "История", "Настройки"],
      own: "Свои", create: "Создать", setup: "Разделы настроек", projects: "Проекты", jobs: "Задания", principals: "Сервисные принципалы" },
  ] as const) {
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    await page.goto(`/playbooks/catalog?lang=${scenario.lang}`);
    await expectRoutedPage(page);

    const sections = page.getByRole("navigation", { name: scenario.sections, exact: true });
    await expect(sections.getByRole("link")).toHaveText([...scenario.tabs]);
    await expect(page.getByRole("link", { name: scenario.principals, exact: true })).toHaveCount(0);

    const own = page.getByRole("tab", { name: scenario.own, exact: true });
    await own.focus();
    await own.press("Enter");
    await expect(own).toHaveAttribute("aria-selected", "true");
    const projects = page.getByRole("link", { name: scenario.projects, exact: true });
    const jobs = page.getByRole("link", { name: scenario.jobs, exact: true });
    await expect(projects).toHaveCount(0);
    await expect(jobs).toHaveCount(0);
    const create = page.getByRole("button", { name: scenario.create, exact: true });
    await create.press("Enter");
    await expect(page.getByRole("menuitem")).toHaveCount(2);
    await page.keyboard.press("Escape");
    await expect(create).toBeFocused();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await captureLayoutThemes(page, proof, `catalog-own-${scenario.lang}-${scenario.width}`);

    const settings = sections.getByRole("link", { name: scenario.tabs[3], exact: true });
    await settings.press("Enter");
    await expect(projects).toHaveAttribute("href", "/playbooks/projects");
    await expect(jobs).toHaveAttribute("href", "/playbooks/jobs");
    await projects.focus();
    await captureLayoutThemes(page, proof, `author-link-focus-${scenario.lang}-${scenario.width}`);
    await projects.press("Enter");
    await expect(page).toHaveURL(/\/playbooks\/projects$/);
    await expectRoutedPage(page);
    const setup = page.getByRole("navigation", { name: scenario.setup, exact: true });
    await expect(setup.getByRole("link", { name: scenario.projects, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(settings).toHaveAttribute("aria-current", "page");
    await captureLayoutThemes(page, proof, `author-projects-${scenario.lang}-${scenario.width}`);

    await page.goBack();
    await expect(page).toHaveURL(/\/playbooks\/settings$/);
    await page.goBack();
    await expect(page).toHaveURL(url => url.pathname === "/playbooks/catalog"
      && url.searchParams.get("source") === "own" && url.searchParams.get("lang") === scenario.lang);
    await expect(own).toHaveAttribute("aria-selected", "true");
    await page.goto(`/playbooks/jobs?lang=${scenario.lang}`);
    await expectRoutedPage(page);
    await expect(setup.getByRole("link", { name: scenario.jobs, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(settings).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", { name: scenario.jobs, exact: true })).toBeVisible();

    await page.goto(`/playbooks/settings/service-principals?lang=${scenario.lang}`);
    await expect(page.getByTestId("page-not-found")).toHaveCount(1);

    await page.goto(`/playbooks/settings?lang=${scenario.lang}`);
    await expectRoutedPage(page);
    await expect(page.getByRole("link", { name: scenario.principals, exact: true })).toHaveCount(0);
    const overview = page.getByRole("region", { name: scenario.lang === "en" ? "Settings" : "Настройки", exact: true });
    await expect(overview.getByRole("link")).toHaveCount(5);
  }
});
