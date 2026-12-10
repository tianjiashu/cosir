import { expect, test, type Locator, type Page } from "@playwright/test";
import type { Editor, JSONContent } from "@tiptap/core";

import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { stubWorkspaceFiles } from "./workspace-files-stubs";
import { activity, agentMessagePart, assistantMessage, queuedMessage, toolCallPart, transportState, userMessage } from "../unit/transport-fixtures";
import type { TransportMessage } from "@/lib/assistant/contract";

/**
 * 胶囊是对象（工作包 C）：输入框与已发送消息里的 `<file>` / `<ref>` / Skill 胶囊点击打开（与链接同一个打开器）、
 * 右键是对象菜单、可拖出；已发送消息「再次编辑」「存为常用提示词」；来信单独成条与并入回复同一个菜单。
 */
const SENT = '请对照 <ref path="src/main.ts" lines="2-3" /> 和 <file path="/tmp/notes.md" /> 修改';

const menu = (page: Page) => page.getByRole("menu");
const item = (page: Page, name: string) => menu(page).getByRole("menuitem", { name, exact: true });

function sentMessage(text = SENT): TransportMessage {
  return { ...userMessage("u", 1), parts: [{ type: "text", text, status: "completed" }] };
}

async function seed(page: Page, request: import("@playwright/test").APIRequestContext, messages: TransportMessage[], extra: Parameters<typeof transportState>[0] = {}) {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "胶囊对象" } });
  await request.post(`${API_ORIGIN}/__test__/seed-state`, {
    data: { sessionId: 42, state: transportState({ messages, activity: activity(1, "completed"), ...extra }) },
  });
  await installFakeDesktopHost(page);
  await stubWorkspaceFiles(page, { files: { "src/main.ts": { size: 40 }, "/tmp/notes.md": { size: 10 } } });
  await page.goto("/sessions/42");
}

async function setDocument(input: Locator, content: JSONContent[]) {
  await input.evaluate((element, content) => {
    (element as HTMLElement & { editor: Editor }).editor.commands.setContent({ type: "doc", content });
  }, content);
}

test("已发送消息里的胶囊：点击打开、右键是对象层接消息层、可拖到访达", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await seed(page, request, [sentMessage(), assistantMessage("a", 1, [{ type: "text", text: "好的", status: "completed", finalReply: true }])]);
  const bubble = page.locator('[data-role="user"]');
  const reference = bubble.locator("[data-workspace-reference]");

  // 点击引用：与链接同一个打开器，在文件浏览器打开当前文件。
  await reference.getByRole("button", { name: "查看引用 main.ts" }).click();
  await expect(page.getByTestId("workspace-files-surface").getByRole("navigation", { name: "文件路径" })).toContainText("main.ts");

  // 右键引用：对象层（文件那一组）在前，后面接消息层。
  await reference.click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
  await expect(item(page, "再次编辑")).toBeVisible();
  await menu(page).getByRole("menuitem", { name: "复制", exact: true }).first().hover();
  await item(page, "相对路径").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("src/main.ts");

  // 本机文件胶囊同样是对象；拖出交给宿主发起系统拖动。
  const file = bubble.locator('[data-object-target]').filter({ hasText: "notes.md" });
  await file.click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("sent-capsule-menu.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(file).toHaveAttribute("draggable", "true");
  await file.dispatchEvent("dragstart");
  await expect.poll(async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.startDrag").map((call) => call.args[0]))
    .toEqual([["/tmp/notes.md"]]);
});

test("输入框里的胶囊有自己的对象菜单，编辑区文字的右键留给宿主原生菜单", async ({ page, request }) => {
  await seed(page, request, [sentMessage("你好"), assistantMessage("a", 1, [{ type: "text", text: "好的", status: "completed", finalReply: true }])]);
  const input = page.getByLabel("消息输入", { exact: true });
  await expect(input).toBeEditable();
  await setDocument(input, [{ type: "paragraph", content: [
    { type: "text", text: "看看 " },
    { type: "capsuleToken", attrs: { capsule: { kind: "ref", path: "src/main.ts" } } },
    { type: "text", text: " 和 " },
    { type: "capsuleToken", attrs: { capsule: { kind: "skill", name: "review", path: "/tmp/notes.md" } } },
  ] }]);
  const chip = input.locator("[data-workspace-reference]");
  await chip.click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
  // 胶囊菜单只有对象层：消息层（再次编辑等）不在输入框里出现。
  await expect(item(page, "再次编辑")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("composer-capsule-menu.png"), animations: "disabled" });
  await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);

  // 编辑区文字：应用不弹菜单、也不拦截（`defaultPrevented` 为假），宿主据此出原生的剪切、复制、粘贴。
  const prevented = await input.getByText("看看").evaluate((element) => {
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 1, clientY: 1 });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(false);
  await expect(menu(page)).toHaveCount(0);

  // 点击引用打开；删除按钮照旧。
  await chip.getByRole("button", { name: "查看引用 main.ts" }).click();
  await expect(page.getByTestId("workspace-files-surface").getByRole("navigation", { name: "文件路径" })).toContainText("main.ts");
  await chip.getByRole("button", { name: "移除引用 main.ts" }).click();
  await expect(input.locator("[data-workspace-reference]")).toHaveCount(0);
});

test("再次编辑把内容（含胶囊）放回输入框、原消息不动，已有草稿保留在后；存为常用提示词只存文字且不重复", async ({ page, request }) => {
  await seed(page, request, [sentMessage(), assistantMessage("a", 1, [{ type: "text", text: "好的", status: "completed", finalReply: true }])]);
  const input = page.getByLabel("消息输入", { exact: true });
  await expect(input).toBeEditable();
  await input.fill("我的草稿");
  const bubble = page.locator('[data-role="user"]');
  await bubble.hover();
  await bubble.getByRole("button", { name: "再次编辑", exact: true }).click();
  await expect(input.locator("[data-workspace-reference]")).toHaveCount(1);
  await expect(input.locator('[data-capsule-kind="file"]')).toHaveCount(1);
  await expect(input).toContainText("请对照");
  await expect(input).toContainText("我的草稿");
  // 原消息仍在：不撤回。
  await expect(bubble).toContainText("请对照");
  await page.screenshot({ path: test.info().outputPath("edit-again.png"), animations: "disabled" });

  await bubble.getByText("请对照").click({ button: "right" });
  await item(page, "存为常用提示词").click();
  await expect(page.getByText("已存为常用提示词")).toBeVisible();
  await bubble.getByText("请对照").click({ button: "right" });
  await item(page, "存为常用提示词").click();
  await expect(page.getByText("常用提示词里已有这条")).toBeVisible();
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("cosir:favorite-prompts") ?? "{}"));
  expect(stored.state.prompts).toEqual([expect.objectContaining({ title: "请对照 和 修改", content: "请对照 和 修改" })]);
});

test("来信单独成条与并入回复同一个菜单：复制消息原文，不出现回复的菜单", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const letter = { ...agentMessagePart("letter-in-turn", "回合里的来信"), text: "回合里的来信" };
  await seed(page, request, [
    sentMessage("开始"),
    assistantMessage("a", 1, [letter, { type: "text", text: "我继续核对。", status: "completed", finalReply: true }]),
  ], { queuedMessages: [{ ...queuedMessage("inbound", "还没并入的来信", "immediate"), source: { sessionId: 9, name: "主会话", report: null } }] });

  const rows = page.locator('[data-slot="agent-message-toggle"]');
  await expect(rows).toHaveCount(2);
  for (const index of [0, 1]) {
    await rows.nth(index).click({ button: "right" });
    await expect(item(page, "复制消息原文")).toBeVisible();
    await expect(item(page, "复制回复")).toHaveCount(0);
    await expect(menu(page).getByRole("menuitem", { name: /从这里分叉/ })).toHaveCount(0);
    await page.keyboard.press("Escape");
  }
  await rows.first().click({ button: "right" });
  await item(page, "复制消息原文").click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("回合里的来信");
  // 回复正文的右键仍是回复的菜单。
  await page.getByText("我继续核对。").click({ button: "right" });
  await expect(item(page, "复制回复")).toBeVisible();
});


// 胶囊几乎整块是打开按钮：它若在 mousedown 上 preventDefault，Chromium 不会从它开始拖动（`components/ui/inline-token.tsx`）。
test("已发送消息里的本机文件胶囊可以用真实手势拖出", async ({ page, request }) => {
  await seed(page, request, [sentMessage(), assistantMessage("a", 1, [{ type: "text", text: "好的", status: "completed", finalReply: true }])]);
  const file = page.locator('[data-role="user"] [data-object-target]').filter({ hasText: "notes.md" });
  const box = (await file.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2 + 40, { steps: 5 });
  await page.mouse.up();
  await expect.poll(async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.startDrag").length, { timeout: 2000 }).toBe(1);
});

test("工具卡里的工作区路径（文件列表、搜索命中）是对象：右键文件菜单，拖出的是按当前工作区换出的绝对路径", async ({ page, request }) => {
  await seed(page, request, [sentMessage("找文件"), assistantMessage("a", 1, [
    toolCallPart("find", "find_files", { status: "completed", displayData: { kind: "file-list", files: [{ path: "src/main.ts" }], pattern: "*.ts", path: ".", page: { offset: 0, total: 1 }, match_count: 1 } }),
    { type: "text", text: "找到了", status: "completed", finalReply: true },
  ])]);
  const process = page.locator('[data-slot="process-head"]');
  if (await process.count() && await process.getAttribute("aria-expanded") === "false") await process.click();
  const head = page.locator('[data-slot="activity-head"]');
  if (await head.getAttribute("aria-expanded") === "false") await head.click();
  const call = page.locator('[data-tool-call-id="find"]');
  await call.locator('[data-slot="call-row"]').click();
  const path = call.getByRole("button", { name: /src\/main\.ts/ });
  await expect(path).toHaveAttribute("draggable", "true");
  await path.dispatchEvent("dragstart");
  await expect.poll(async () => (await fakeBrowserCalls(page)).filter((entry) => entry.method === "files.startDrag").map((entry) => entry.args[0]))
    .toEqual([["/demo/src/main.ts"]]);
  await path.click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
});
