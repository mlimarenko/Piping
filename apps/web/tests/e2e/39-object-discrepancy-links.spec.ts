import { expect, test } from "./fixtures";

const objectId = "00000000-0000-4000-8001-000000000002";
const links = [
  { provider_id: "92834059-c39f-4b2d-aaf2-b8494920b471", conflict_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", provider_name: "Amsterdam inventory" },
  { provider_id: "92834059-c39f-4b2d-aaf2-b8494920b472", conflict_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeef", provider_name: "Berlin inventory" },
];

for (const width of [1440, 390]) {
  for (const duplicate of [false, true]) {
  test(`object discrepancy choices at ${width}px, ${duplicate ? "same" : "different"} names`, async ({ appPage: page }, testInfo) => {
    const response = links.map(link => ({ ...link, provider_name: duplicate ? "Shared inventory" : link.provider_name }));
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(({ response }) => {
      const native = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const request = input instanceof Request ? input.clone() : new Request(input, init);
        if (new URL(request.url).pathname === "/api/v1/sync/conflicts/object-link") return Response.json(response);
        return native(input, init);
      };
    }, { response });
    await page.goto(`/inventory/resources/Devices/${objectId}?lang=en`);
    const trigger = page.getByRole("button", { name: "Discrepancies" });
    await expect(trigger).toBeVisible();
    await trigger.focus();
    await page.keyboard.press("Enter");
    for (const link of response) {
      const item = page.getByRole("menuitem", { name: duplicate ? new RegExp(`${link.provider_name}.*${link.provider_id}`) : link.provider_name });
      await expect(item).toBeVisible();
      await expect(item).toHaveAttribute("href", `/inventory/sync/${link.provider_id}/discrepancies?conflict=${link.conflict_id}`);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`choices-${width}-${duplicate ? "same" : "different"}.png`), fullPage: true, animations: "disabled" });
    await page.keyboard.press("Escape");
    await expect(trigger).toBeFocused();
  });
  }
}
