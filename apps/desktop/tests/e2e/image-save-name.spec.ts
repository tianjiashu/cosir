import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { parseSaveAsSource } from "../../electron/main/files/file-params";
import type { TransportMessagePart } from "../../lib/assistant/contract";
import { toolCallPart } from "../unit/transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 没有对应文件的图片（MCP 结果、网页截图、用户附件、本机网页图片）从灯箱另存为：界面真正交给宿主的名字，宿主要收下，
 * 扩展名是图片的真实类型；同一张图从汇总行与调用详情存，名字相同。
 * 潜在缺陷：把给人看的文字（「服务 / 工具」、网页标题、地址）直接当文件名，宿主以「文件名不合法」拒绝。
 */
const SESSION_ID = 42;
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");
const asset = (letter: string) => letter.repeat(64);

const mcp = (tool: string, count = 1) => toolCallPart("call", "mcp_call", {
  status: "completed", args: {},
  displayData: { kind: "mcp-tool-result", server_name: "server", tool_name: tool, images: ["a", "c"].slice(0, count).map(asset) },
});
const screenshot = (title: string) => toolCallPart("call", "browser_screenshot", {
  status: "completed", args: {},
  displayData: { kind: "browser-page", tab_id: "t1", url: "https://example.com/reports?id=1", title, screenshot: asset("b") },
});

async function open(page: Page, parts: TransportMessagePart[], userParts: TransportMessagePart[] = [{ type: "text", text: "画一张图", status: "completed" }]) {
  await installFakeDesktopHost(page);
  await page.route("**/attachments/*/content", (route) => route.fulfill({ path: CHART, contentType: "image/png" }));
  await page.route("http://localhost:7777/**", (route) => route.fulfill({ path: CHART, contentType: "image/png", headers: { "access-control-allow-origin": "*" } }));
  await seedState(page.request, SESSION_ID, completedState(1, { id: "u-1", parts: userParts }, [...parts, { type: "text", text: "完成", status: "completed", finalReply: true }]));
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByText("完成", { exact: true }).last()).toBeVisible();
}

async function expandProcess(page: Page) {
  const head = page.locator('[data-slot="process-head"]');
  await expect(head).toBeVisible();
  if (await head.getAttribute("aria-expanded") === "false") await head.click();
}

const openFromSummary = (page: Page) => page.locator('[data-slot="activity-images"]').getByRole("button", { name: /^预览图片/ }).first().click();

async function openFromDetail(page: Page) {
  await page.locator('[data-slot="activity-head"]').click();
  await page.locator('[data-tool-call-id="call"] [data-slot="call-row"]').click();
  await page.locator('[data-tool-call-id="call"]').getByRole("button", { name: /^预览图片/ }).first().click();
}

/** 在打开的灯箱里另存为，返回交给宿主的名字；名字先过宿主真正的参数校验。 */
async function savedName(page: Page): Promise<string> {
  const names = async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.saveAs").map((call) => (call.args[0] as { name: string }).name);
  const before = (await names()).length;
  const lightbox = page.getByRole("dialog", { name: "放大的图片" });
  await lightbox.getByRole("button", { name: "另存为", exact: true }).click();
  await expect.poll(async () => (await names()).length).toBe(before + 1);
  await page.keyboard.press("Escape");
  await expect(lightbox).toHaveCount(0);
  const name = (await names()).at(-1)!;
  expect(() => parseSaveAsSource({ bytes: new Uint8Array(1), name }), name).not.toThrow();
  return name;
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "图片名字" } });
});

for (const { source, part, expected } of [
  { source: "MCP 图片", part: mcp("draw"), expected: "draw 图片.png" },
  { source: "MCP 多张图片", part: mcp("draw", 2), expected: "draw 图片 1.png" },
  { source: "工具名带 / 的 MCP 图片", part: mcp("img/draw"), expected: "img-draw 图片.png" },
  { source: "普通标题的网页截图", part: screenshot("季度报表"), expected: "季度报表.png" },
  { source: "标题带 / 的网页截图", part: screenshot("Docs / API"), expected: "Docs - API.png" },
  { source: "标题像文件名的网页截图", part: screenshot("Next.js"), expected: "Next.js.png" },
  { source: "没有标题的网页截图", part: screenshot(""), expected: "网页截图.png" },
  { source: "标题超长的网页截图", part: screenshot("长".repeat(300)), expected: `${"长".repeat(80)}.png` },
]) test(`${source}：从汇总行与调用详情都能存，名字相同`, async ({ page }) => {
  await open(page, [part]);
  await expandProcess(page);
  await openFromSummary(page);
  expect(await savedName(page)).toBe(expected);
  await openFromDetail(page);
  expect(await savedName(page)).toBe(expected);
});

test("用户附件：按发送顺序编号", async ({ page }) => {
  await open(page, [], [{ type: "image", image: `cosir-attachment://${asset("a")}` }, { type: "text", text: "看", status: "completed" }]);
  await page.locator('[data-slot="user-message-images"]').getByRole("button", { name: /^预览图片/ }).click();
  expect(await savedName(page)).toBe("图片-1.png");
});

for (const { source, url, expected } of [
  { source: "地址带文件名", url: "http://localhost:7777/a/plot.png", expected: "plot.png" },
  { source: "根地址", url: "http://localhost:7777/?plot=1", expected: "走势图.png" },
]) test(`正文里的本机网页图片，${source}`, async ({ page }) => {
  await open(page, [{ type: "text", text: `![走势图](${url})`, status: "completed", finalReply: true }]);
  await page.locator('[data-slot="markdown-image"]').click();
  expect(await savedName(page)).toBe(expected);
});
