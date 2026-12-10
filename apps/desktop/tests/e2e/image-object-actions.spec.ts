import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { TransportMessagePart, TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 所有图片同一组动作（方案「有意改变」第 3 条）：回复正文里的本地图片、用户附件在缩略图右键、灯箱工具栏与灯箱内右键都给
 * 「复制图片 · 另存为 · 作为图片添加到对话」，对应着文件时再给文件那一组（灯箱里收进「⋯」）。
 *
 * 潜在缺陷：灯箱是模态弹层、菜单渲染在弹层外的 portal 里——点菜单项被当成点了弹层外面，灯箱连同菜单一起卸载、动作没执行；
 * 回复里的相对路径图片落回库默认的 img，直接拿相对地址加载成破图。
 */
const SESSION_ID = 42;
const LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };
const CHART = path.join(__dirname, "fixtures/deliverables/chart.png");

function replyState(text: string, userParts: TransportMessagePart[] = [{ type: "text", text: "画一张图", status: "completed" }]): TransportState {
  const state = completedState(1, { id: "u-1", parts: userParts }, [{ type: "text", text, status: "completed", finalReply: true }]);
  return { ...state, activity: { ...state.activity!, launch: LAUNCH } };
}

async function open(page: Page, state: TransportState) {
  await installFakeDesktopHost(page);
  await stubWorkspaceFiles(page, {
    files: { "docs/chart.png": { size: 1413, kind: "image", width: 640, height: 400 } },
    images: { "docs/chart.png": CHART },
  });
  await page.route("**/attachments/*/content", (route) => route.fulfill({ path: CHART, contentType: "image/png" }));
  await seedState(page.request, SESSION_ID, state);
  await page.goto(`/sessions/${SESSION_ID}`);
}

async function saveAsCalls(page: Page) {
  return (await fakeBrowserCalls(page)).filter((call) => call.method === "files.saveAs").map((call) => call.args[0]);
}

const IMAGE_ACTIONS = ["复制图片", "另存为", "作为图片添加到对话"];

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "图片动作" } });
});

test("回复正文里的工作区图片：经文件资源显示，右键给图片与文件两组动作", async ({ page }) => {
  await open(page, replyState("走势如下：\n\n![走势图](docs/chart.png)"));
  const image = page.locator('[data-slot="markdown-image"]');
  await expect(image.locator("img")).toHaveAttribute("src", /\/files\/resource\?.*path=docs%2Fchart\.png/);
  await expect(image.locator("img")).toHaveJSProperty("complete", true);
  expect(await image.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(1);
  // 对应着文件：可拖出（拖出的是文件本身，由宿主发起系统拖动）。
  await expect(image).toHaveAttribute("draggable", "true");

  await image.click({ button: "right" });
  const items = page.getByRole("menuitem");
  await expect(items.first()).toHaveText("复制图片");
  await expect(items.nth(1)).toHaveText("另存为");
  await expect(items.nth(2)).toHaveText("作为图片添加到对话");
  // 图片对应着文件：后面接文件那一组（另存为不重复）。
  await expect(page.getByRole("menuitem", { name: "打开方式" })).toBeVisible();
  await page.getByRole("menuitem", { name: "另存为" }).click();
  await expect.poll(() => saveAsCalls(page)).toEqual([{ path: "/demo/docs/chart.png" }]);
});

test("灯箱：工具栏与右键是同一组动作，点菜单项不关灯箱；对应文件时「⋯」给完整菜单", async ({ page }) => {
  await open(page, replyState("![走势图](docs/chart.png)"));
  await page.getByRole("button", { name: "预览图片 走势图" }).click();
  const lightbox = page.getByRole("dialog", { name: "放大的图片" });
  await expect(lightbox.getByRole("button", { name: "关闭放大图片" })).toBeFocused();
  const toolbar = lightbox.locator('[data-slot="lightbox-toolbar"]');
  for (const name of IMAGE_ACTIONS) await expect(toolbar.getByRole("button", { name })).toBeVisible();

  await toolbar.getByRole("button", { name: "另存为" }).click();
  await expect.poll(() => saveAsCalls(page)).toEqual([{ path: "/demo/docs/chart.png" }]);
  await expect(lightbox).toBeVisible();

  await lightbox.getByRole("img", { name: "走势图" }).click({ button: "right" });
  await expect(page.getByRole("menuitem").first()).toHaveText("复制图片");
  await page.getByRole("menuitem", { name: "另存为" }).click();
  await expect.poll(async () => (await saveAsCalls(page)).length).toBe(2);
  await expect(lightbox).toBeVisible();

  await toolbar.getByRole("button", { name: "更多操作 chart.png" }).click();
  await expect(page.getByRole("menuitem", { name: "打开方式" })).toBeVisible();
  // Esc 先关菜单，灯箱留着；再按一次才关灯箱。
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(lightbox).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(lightbox).toBeHidden();
});

test("用户附件图片：只有图片那一组，另存为取原图字节，添加到对话进输入框的图片附件", async ({ page }) => {
  const asset = "0".repeat(64);
  await open(page, replyState("收到。", [{ type: "image", image: `cosir-attachment://${asset}` }]));
  // 附件没有文件：方块不可拖出。
  await expect(page.locator('[data-slot="image-tile"]')).toHaveAttribute("draggable", "false");
  await page.getByRole("button", { name: "预览图片 图片 1" }).click({ button: "right" });
  // 对象层之后是消息层（复制消息等），只看对象层；附件不对应文件，没有文件那一组。
  const items = page.getByRole("menuitem");
  for (const [index, name] of IMAGE_ACTIONS.entries()) await expect(items.nth(index)).toHaveText(name);
  await expect(page.getByRole("menuitem", { name: "打开方式" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "预览图片 图片 1" }).click();
  const toolbar = page.getByRole("dialog", { name: "放大的图片" }).locator('[data-slot="lightbox-toolbar"]');
  await expect(toolbar.getByRole("button", { name: /更多操作/ })).toHaveCount(0);
  await toolbar.getByRole("button", { name: "另存为" }).click();
  // 附件名没有后缀，另存时按原图的类型补上（`ObjectActions.withImageExtension`）。
  await expect.poll(() => saveAsCalls(page)).toEqual([{ name: expect.stringMatching(/^图片-1\.[a-z]+$/) as unknown as string, byteLength: expect.any(Number) as unknown as number }]);

  await toolbar.getByRole("button", { name: "作为图片添加到对话" }).click();
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-slot="composer-image-card"]')).toHaveCount(1);
});
