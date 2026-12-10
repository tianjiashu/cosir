import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { toolCallPart } from "../unit/transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { dragSelect, PRESS_MS } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 摘录的出处是谁、属于哪个会话，由内容自己声明（`lib/text-selection/excerpt-origin`）。
 *
 * 潜在缺陷：按消息气泡推断——子 Agent 详情里的回复、工具卡里的命令输出与别的会话的输出，都会告诉模型是它自己说的；
 * 主 Agent 写的任务说明会说成用户说的。
 */
const MAIN = 42;
const CHILD = 501;
const text = (value: string, extra: object = {}) => ({ type: "text", text: value, status: "completed", ...extra }) as TransportMessagePart;

/** 同一批工具结果放进主会话与子 Agent 的会话，各看出处怎么说。 */
const TOOL_PARTS = [
  toolCallPart("term", "execute_terminal", {
    status: "completed", args: { command: "npm test" },
    displayData: { kind: "terminal-result", command: "npm test", output: "命令打印的文字", exit_code: 0 },
  }),
  toolCallPart("search", "search_content", {
    status: "completed", args: { pattern: "命中" },
    displayData: { kind: "content-search-results", pattern: "命中", match_count: 1, matches: [{ path: "a.txt", line: 3, content: "搜到的这一行", is_match: true }] },
  }),
  toolCallPart("read", "session_read", {
    status: "completed", args: { session_id: 7 },
    displayData: { kind: "agent-session-result", operation: "read", session_id: 7, agent_name: "助手", final_output: "另一个会话的输出", end_reason: null },
  }),
  toolCallPart("edit", "edit_file", {
    status: "completed", args: { path: "notes.txt" },
    displayData: { kind: "file-changes", changes: [{
      workspacePath: "notes.txt", absolutePath: "/w/notes.txt", status: "modified", insertions: 1, deletions: 1,
      patch: "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n keep\n-start\n+final\n",
    }] },
  }),
];

const bars = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
const dockOf = (page: Page) => page.getByRole("complementary", { name: "右侧面板" });

async function add(page: Page, scope: Locator, from: string, to: string) {
  const before = await bars(page).count();
  await dragSelect(page, scope, from, to);
  await page.locator('[data-slot="selection-toolbar"]').getByRole("button", { name: "添加到对话", exact: true }).click({ delay: PRESS_MS });
  await expect(bars(page)).toHaveCount(before + 1);
}

/** 点发送，读出每条摘录的出处（种类、会话、名字）与原文首行。 */
async function sentOrigins(page: Page): Promise<string[]> {
  const request = page.waitForRequest((req) => req.url().endsWith(`/sessions/${MAIN}/messages`) && req.method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const body = ((await request).postDataJSON() as { message: { parts: { text: string }[] } }).message.parts[0]!.text;
  return [...body.matchAll(/<quote (.*?) ?text="[^"]*"/g)].map((match) => match[1]!);
}

async function seedChild(request: APIRequestContext, parts: TransportMessagePart[]) {
  const child = completedState(3, { id: "task", parts: [text("主会话写的任务说明")] }, parts);
  child.messages[0]!.origin = { sessionId: MAIN, name: "委派主会话", relation: "delegated" };
  await seedState(request, CHILD, child);
}

/** 从侧栏卡或看板列表进子 Agent 详情。 */
async function openChild(page: Page): Promise<Locator> {
  await page.goto(`/sessions/${MAIN}`);
  await expect(page.locator('[data-tool-call-id="delegate-ref-500"]')).toBeVisible();
  const dock = dockOf(page);
  const card = page.getByRole("region", { name: "后台任务" });
  if (!await card.isVisible()) await page.getByRole("button", { name: /会话侧栏/ }).first().click();
  const row = (scope: Locator) => scope.locator('[data-background-task][data-kind="session"]').filter({ hasText: "审查代码" }).getByRole("button", { name: "审查代码" });
  if (!await row(card).isVisible()) {
    await card.getByRole("button", { name: /已结束/ }).click();
    await row(dock).click();
  } else await row(card).click();
  const header = dock.locator('[data-slot="board-child-header"]');
  await expect(header).toContainText("审查代码");
  return dock.locator('[data-slot="board-child-session"]');
}

async function expandCalls(scope: Locator, ids: string[]) {
  const process = scope.locator('[data-slot="process-head"]');
  if (await process.count() && await process.getAttribute("aria-expanded") === "false") await process.click();
  const head = scope.locator('[data-slot="activity-head"]').first();
  if (await head.count() && await head.getAttribute("aria-expanded") === "false") await head.click();
  for (const id of ids) {
    const row = scope.locator(`[data-tool-call-id="${id}"] [data-slot="call-row"]`);
    if (await row.getAttribute("aria-expanded") === "false") await row.click();
  }
  // 展开有高度动画，拖选按坐标走：等动画收尾再量。
  await scope.evaluate((root) => Promise.all(root.getAnimations({ subtree: true }).filter((animation) => animation.effect?.getComputedTiming().iterations !== Infinity).map((animation) => animation.finished.catch(() => undefined))));
}

const call = (scope: Locator, id: string) => scope.locator(`[data-tool-call-id="${id}"]`);

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-delegation`);
});

test("子 Agent 详情：回复、来信写明是哪个会话；主 Agent 写的任务说明摘回主会话是它自己的话", async ({ page, request }) => {
  await seedChild(request, [
    { type: "agent-message", id: "m1", text: "孙会话的来信", source: { sessionId: 601, name: "孙会话", report: null } },
    text("子会话自己的结论", { finalReply: true }),
  ]);
  const child = await openChild(page);
  await add(page, child, "子会话自己", "结论");
  await add(page, child, "主会话写的", "任务说明");
  await child.locator('[data-slot="agent-message-toggle"]').click();
  await add(page, child, "孙会话的", "来信");

  await expect(bars(page)).toHaveText(["审查代码“子会话自己的结论”", "“主会话写的任务说明”", "孙会话“孙会话的来信”"]);
  expect(await sentOrigins(page)).toEqual([
    'source="reply" session="501" name="审查代码"',
    'source="reply"',
    'source="reply" session="601" name="孙会话"',
  ]);
});

test("子 Agent 详情里的命令输出（卡片与阅读器）与工具结果都写明会话", async ({ page, request }) => {
  await seedChild(request, [...TOOL_PARTS, text("都看完了", { finalReply: true })]);
  const child = await openChild(page);
  await expandCalls(child, ["term", "search", "read"]);
  await add(page, call(child, "term"), "命令打印", "文字");
  await add(page, call(child, "search"), "搜到的", "这一行");
  await add(page, call(child, "read"), "另一个会话", "输出");

  await call(child, "term").locator('[data-terminal-mode="preview"]').hover();
  await call(child, "term").getByRole("button", { name: "查看输出" }).click();
  const screen = page.locator("[data-terminal-reader] .xterm-screen");
  await expect(screen).toBeVisible();
  await expect.poll(async () => {
    const box = (await screen.boundingBox())!;
    await page.mouse.move(box.x + 2, box.y + 8);
    await page.mouse.down();
    await page.mouse.move(box.x + 200, box.y + 8, { steps: 8 });
    await page.mouse.up();
    return page.locator('[data-slot="selection-toolbar"]').isVisible();
  }).toBe(true);
  await page.locator('[data-slot="selection-toolbar"]').getByRole("button", { name: "添加到对话", exact: true }).click({ delay: PRESS_MS });
  await expect(bars(page)).toHaveCount(4);
  await page.keyboard.press("Escape");
  await expect(page.locator("[data-terminal-reader]")).toHaveCount(0);

  expect(await sentOrigins(page)).toEqual([
    'source="terminal" session="501" name="审查代码"',
    'source="tool" session="501" name="审查代码"',
    'source="reply" session="7" name="助手"',
    'source="terminal" session="501" name="审查代码"',
  ]);
});

test("自己会话的工具卡：命令输出是终端、搜索与改动是工具结果、读到的别的会话输出写明会话", async ({ page, request }) => {
  await seedState(request, MAIN, completedState(1, { id: "u", parts: [text("看一下")] }, [...TOOL_PARTS, text("看完了", { finalReply: true })]));
  await page.goto(`/sessions/${MAIN}`);
  await expect(page.getByText("看完了")).toBeVisible();
  const turn = page.locator('[data-role="assistant"]');
  await expandCalls(turn, ["term", "search", "read"]);
  await add(page, call(turn, "term"), "命令打印", "文字");
  await add(page, call(turn, "search"), "搜到的", "这一行");
  await add(page, call(turn, "read"), "另一个会话", "输出");
  const changes = page.locator('[data-slot="changes-card"]');
  await changes.getByRole("button", { name: /notes\.txt/ }).first().click();
  await add(page, changes, "keep", "final");

  await expect(bars(page).nth(0)).toContainText("终端输出");
  await expect(bars(page).nth(1)).not.toContainText("工具");
  await expect(bars(page).nth(2)).toContainText("助手");
  expect(await sentOrigins(page)).toEqual(['source="terminal"', 'source="tool"', 'source="reply" session="7" name="助手"', 'source="tool"']);
});

test("一次选中跨了回复与工具输出：算这条回复的作者", async ({ page, request }) => {
  await seedState(request, MAIN, completedState(1, { id: "u", parts: [text("看一下")] }, [...TOOL_PARTS.slice(0, 1), text("看完了", { finalReply: true })]));
  await page.goto(`/sessions/${MAIN}`);
  const turn = page.locator('[data-role="assistant"]');
  await expect(page.getByText("看完了")).toBeVisible();
  await expandCalls(turn, ["term"]);
  await add(page, turn, "命令打印", "看完了");
  expect(await sentOrigins(page)).toEqual(['source="reply"']);
});

test("摘录条与已发送引文上的会话名可点：回到子 Agent 详情", async ({ page, request }) => {
  await seedChild(request, [text("子会话自己的结论", { finalReply: true })]);
  const child = await openChild(page);
  await add(page, child, "子会话自己", "结论");
  const dock = dockOf(page);
  const header = dock.locator('[data-slot="board-child-header"]');
  await dock.getByRole("button", { name: "返回后台任务" }).click();
  await expect(header).toHaveCount(0);
  await bars(page).getByRole("button", { name: "审查代码", exact: true }).click();
  await expect(header).toContainText("审查代码");

  await dock.getByRole("button", { name: "返回后台任务" }).click();
  await sentOrigins(page);
  await page.locator("[data-quote-block]").getByRole("button", { name: "审查代码", exact: true }).click();
  await expect(header).toContainText("审查代码");
});
