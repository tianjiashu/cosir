import { expect, test, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart } from "@/lib/assistant/contract";
import { API_ORIGIN as api } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 一条消息最多 20 张图：余量只取决于输入框里此刻有几张（`ComposerImages`）。走真实粘贴、移除与发送，真实 assistant-ui runtime。
 * 潜在缺陷：另记一份数量却漏了某种清空方式（发送、移除），输入框空着却提示已满；或并发的几次添加看到同一个余量而超量。
 */
const SESSION_ID = 100;
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9X8AAAAASUVORK5CYII=";
const cards = (page: Page) => page.locator('[data-slot="composer-image-card"]');
const limitNotice = (page: Page) => page.getByText(/一条消息最多 20 张图片/);
const locator = (index: number) => `cosir-attachment://${index.toString(16).padStart(64, "0")}`;

/** 同一时刻依次到达几次粘贴，`batches` 是每次的张数。 */
async function paste(input: Locator, ...batches: number[]) {
  await input.evaluate((element, { batches, png }) => {
    const bytes = Uint8Array.from(atob(png), (char) => char.charCodeAt(0));
    batches.forEach((count, batch) => {
      const transfer = new DataTransfer();
      for (let index = 0; index < count; index++) transfer.items.add(new File([bytes], `${batch}-${index}.png`, { type: "image/png" }));
      element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
    });
  }, { batches, png: PNG });
}

async function open(page: Page): Promise<Locator> {
  let uploaded = 0;
  await page.route(`${api}/attachments`, (route) => {
    const image = locator(++uploaded);
    return route.fulfill({ json: { id: image.split("//")[1], name: "p.png", contentType: "image/png", byteSize: 68, width: 1, height: 1, locator: image, status: "ready" } });
  });
  await page.route(`${api}/attachments/*/content*`, (route) => route.fulfill({ contentType: "image/png", body: Buffer.from(PNG, "base64") }));
  await page.goto(`/sessions/${SESSION_ID}`);
  const input = page.getByLabel("消息输入", { exact: true });
  await expect(input).toBeEditable();
  await input.focus();
  return input;
}

async function send(page: Page, input: Locator) {
  await input.pressSequentially("看图");
  const response = page.waitForResponse((res) => res.url() === `${api}/sessions/${SESSION_ID}/messages` && res.request().method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  expect((await response).status()).toBe(200);
  await expect(cards(page)).toHaveCount(0);
}

const removeFirst = (page: Page) => page.getByRole("button", { name: /^移除附件/ }).first().click();

test.beforeEach(async ({ request }) => {
  await request.post(`${api}/__test__/reset`);
  await request.post(`${api}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "图片上限" } });
});

test("一次加满 20 张并发送后，下一条消息又能加满 20 张", async ({ page }) => {
  const input = await open(page);
  for (let message = 0; message < 2; message++) {
    await paste(input, 20);
    await expect(cards(page)).toHaveCount(20);
    await expect(limitNotice(page)).toHaveCount(0);
    await send(page, input);
  }
});

test("连续多条各带 1 张图的消息，累计超过 20 张也照常能加", async ({ page }) => {
  test.setTimeout(60_000);
  const input = await open(page);
  for (let message = 1; message <= 21; message++) {
    await paste(input, 1);
    await expect(cards(page), `第 ${message} 条消息`).toHaveCount(1);
    await send(page, input);
  }
});

test("反复添加再移除，累计超过 20 次也照常能加", async ({ page }) => {
  const input = await open(page);
  for (let round = 1; round <= 21; round++) {
    await paste(input, 1);
    await expect(cards(page), `第 ${round} 次添加`).toHaveCount(1);
    await removeFirst(page);
    await expect(cards(page)).toHaveCount(0);
  }
});

for (const { existing, batches } of [
  { existing: 18, batches: [1, 1] },
  { existing: 16, batches: [2, 2] },
  { existing: 0, batches: [10, 10] },
]) test(`已有 ${existing} 张，同一时刻到达 ${batches.join(" + ")} 张：正好放满，不误拒`, async ({ page }) => {
  const input = await open(page);
  if (existing) {
    await paste(input, existing);
    await expect(cards(page)).toHaveCount(existing);
  }
  await paste(input, ...batches);
  await expect(cards(page)).toHaveCount(20);
  await expect(limitNotice(page)).toHaveCount(0);
});

test("已有 19 张，同一时刻到达两次各 1 张：只接纳 1 张并提示", async ({ page }) => {
  const input = await open(page);
  await paste(input, 19);
  await expect(cards(page)).toHaveCount(19);
  await paste(input, 1, 1);
  await expect(limitNotice(page)).toBeVisible();
  await expect(cards(page)).toHaveCount(20);
});

// 恢复类入口直接写回输入框、不截断（截断会丢用户的内容）：放回的图片照样算在数量里，超量时不再接纳新图，移除到有余量后又能加。
test("再次编辑放回的图片使总数超过 20 张：内容不丢，移除到有余量后又能加", async ({ page }) => {
  const images = Array.from({ length: 15 }, (_, index) => ({ type: "image", image: locator(1000 + index) }) as TransportMessagePart);
  await seedState(page.request, SESSION_ID, completedState(1,
    { id: "u-1", parts: [...images, { type: "text", text: "旧消息", status: "completed" }] },
    [{ type: "text", text: "好", status: "completed", finalReply: true }]));
  const input = await open(page);
  await paste(input, 10);
  await expect(cards(page)).toHaveCount(10);
  const bubble = page.locator('[data-role="user"]');
  await bubble.hover();
  await bubble.getByRole("button", { name: "再次编辑", exact: true }).click();
  await expect(cards(page)).toHaveCount(25);
  await paste(input, 1);
  await expect(limitNotice(page)).toBeVisible();
  await expect(cards(page)).toHaveCount(25);
  for (let left = 24; left >= 19; left--) {
    await removeFirst(page);
    await expect(cards(page)).toHaveCount(left);
  }
  await paste(input, 1);
  await expect(cards(page)).toHaveCount(20);
});
