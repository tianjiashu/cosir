import { writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

import { messageText, RealConversationBackend, type ChatMessage, type ModelScript } from "./real-conversation-backend";

/**
 * 真实集成：`read_file` 一个工具读文本也读图片，从页面一路走到真实后端与脚本模型。
 *
 * 守的是合并后的端到端事实，单测够不着的那一段：工具按文件内容判定类型；读到的图片经 observe 写成带图的
 * user 消息、在下一次模型请求里变成 data URL（模型真的拿到了图）；读不了的图片把原因告诉模型；页面上
 * 三种结果各是一行「读取文件」。截图存进测试输出目录，供人工检查调用行。
 */

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
/** 文件头完好、像素数据残缺：认得出是图片，规范化时才失败。 */
const BROKEN_PNG = PNG.subarray(0, 45);
const READS = ["b.py", "shots/login.dat", "broken.png"];

function imageParts(message: ChatMessage): string[] {
  if (!Array.isArray(message.content)) return [];
  return message.content.flatMap((part) => {
    const url = (part as { image_url?: { url?: string } }).image_url?.url;
    return typeof url === "string" ? [url] : [];
  });
}

/**
 * 夹具的 `input` 取「最后一条不是系统通知的 user 消息」，工具图片也是 user 消息，读到图之后它就不再是用户的话。
 * 所以这里自己找用户输入，按它之后的工具结果数决定下一步。
 */
const script: ModelScript = ({ raw }) => {
  const asked = raw.messages.findLastIndex((message) => message.role === "user" && messageText(message).includes("<user_input"));
  if (asked < 0 || !messageText(raw.messages[asked]).includes("读这三个文件")) return { content: "好的。" };
  const done = raw.messages.slice(asked + 1).filter((message) => message.role === "tool").length;
  if (done < READS.length) return { toolCall: { name: "read_file", args: { path: READS[done], offset: 1, limit: 500 } } };
  return { content: `读完了，收到 ${raw.messages.flatMap(imageParts).length} 张图。` };
};

const backend = new RealConversationBackend();

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.beforeAll(async () => {
  await backend.start(script, { supportsImage: true });
  // 图片故意不叫 .png：类型按内容判定，不看扩展名。
  const shots = path.join(backend.workspaceRoot, "shots");
  (await import("node:fs")).mkdirSync(shots);
  writeFileSync(path.join(shots, "login.dat"), PNG);
  writeFileSync(path.join(backend.workspaceRoot, "broken.png"), BROKEN_PNG);
});

test.afterAll(async () => {
  await backend.stop();
});

async function expandAll(page: Page): Promise<void> {
  const collapsed = page.getByRole("button", { name: /展开过程/ });
  for (let guard = 0; guard < 10 && await collapsed.count(); guard++) await collapsed.first().click();
}

test("read_file 读文本、读图片、读不了的图片：模型拿到图，页面各一行", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 860 });
  await backend.route(page);
  const session = await backend.unstartedSession();
  await page.goto(`/sessions/${session}`);

  await page.getByLabel("消息输入").fill("读这三个文件");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("读完了，收到 1 张图。")).toBeVisible({ timeout: 30_000 });

  // 模型侧：工具面里只有 read_file；图片在读到它之后的请求里是 data URL，且排在整批 tool 消息之后。
  const requests = backend.requestsWith("读这三个文件");
  expect(requests[0].tools.map((tool) => tool.function.name)).toContain("read_file");
  expect(requests[0].tools.map((tool) => tool.function.name)).not.toContain("read_image");
  const last = requests.at(-1)!;
  const results = last.messages.filter((message) => message.role === "tool").map(messageText);
  expect(results[0]).toContain("[lines 1-2 of 2]\n1| def side():");
  expect(results[1]).toBe("image, 1x1; it follows this result.");
  expect(results[2]).toContain("damaged or unsafe image");
  const carrier = last.messages.find((message) => imageParts(message).length > 0)!;
  expect(carrier.role).toBe("user");
  expect(messageText(carrier)).toContain("<tool_image");
  expect(imageParts(carrier)[0]).toMatch(/^data:image\/png;base64,/);
  // 读到图片后的第一次请求就带着它：图片紧跟产生它的那批 tool 消息。
  expect(requests[2].messages.flatMap(imageParts)).toHaveLength(1);

  // 页面侧：三行都是「读取文件」，图片行写尺寸、能打开原文件，读不了的那行只画失败标志。
  await expandAll(page);
  // 三次读取是一个活动段：过程展开后还要点开这一段才看得到各调用行。
  await page.locator('[data-slot="activity-head"]').first().click();
  const rows = page.locator("[data-tool-call-id]");
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText("读取文件");
  await expect(rows.nth(0).locator('[data-slot="call-target"]')).toContainText("b.py");
  await expect(rows.nth(1)).toContainText("1×1");
  await expect(rows.nth(1).getByRole("button", { name: "在文件浏览器打开 shots/login.dat", exact: true })).toHaveCount(1);
  // 读不了的图片：失败只画标志，原因给模型。
  await expect(rows.nth(2).locator('[data-call-status="failed"]')).toBeVisible();
  await rows.nth(1).locator('[data-slot="call-row"]').click();
  await expect(rows.nth(1).locator('[data-slot="image-tile"]')).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath("read-file-rows.png"), animations: "disabled" });

  // 读过的图片也是已读文件：它被改掉后，下一次请求前模型会收到变更通知。
  writeFileSync(path.join(backend.workspaceRoot, "shots", "login.dat"), Buffer.concat([PNG, Buffer.from([0])]));
  await page.getByLabel("消息输入").fill("继续");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("好的。")).toBeVisible({ timeout: 30_000 });
  const notice = backend.requestsWith("继续").at(-1)!.messages.map(messageText).join("\n");
  expect(notice).toContain("shots/login.dat");
});
