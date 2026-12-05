import { expect, test } from "@playwright/test";

import type { TransportState } from "../../lib/assistant/contract";
import { seedState } from "./transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";

/** 手动分叉出的会话：继承来的历史只读展示，不操作来源会话（来源可能已被删除）。 */
const LAUNCH = { modelConfigId: null, reasoningEffort: null };

const parentState: TransportState = {
  title: "分叉会话",
  messages: [
    {
      id: "1", role: "user", turn: 1, inherited: false, clientMessageId: null, outcome: null, source: null,
      parts: [{ type: "text", text: "前后端一起改", status: "completed" }],
    },
    {
      id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, clientMessageId: null, source: null,
      outcome: { status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, durationMs: 0 },
      parts: [{ type: "text", text: "好的", status: "completed" }],
    },
  ],
  messageOffset: 0,
  activity: null,
  queuedMessages: [], outputs: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
};

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 9, title: "分叉会话" } });
});

test("手动分叉的历史可读、截图可查看，但不操作来源会话", async ({ page, request }) => {
  const sourceRequests: string[] = [];
  page.on("request", request => { if (/\/sessions\/991\b/.test(request.url())) sourceRequests.push(request.url()); });
  const assetId = "a".repeat(64);
  await page.route(`${origin}/workspaces/7/attachments/${assetId}/content`, route => route.fulfill({ contentType: "image/png", body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8n8AAAAASUVORK5CYII=", "base64") }));
  await seedState(request, 9, {
    ...parentState, activity: null,
    lineage: { startedSessions: [], fork: { sourceSessionId: 991, sourceTitle: "已删除的来源", initialLaunch: LAUNCH } },
    messages: [
      { ...parentState.messages[0], inherited: true, clientMessageId: null },
      { ...parentState.messages[1], inherited: true, clientMessageId: null,
        outcome: null,
        parts: [
          { type: "tool-call", presentation: "quiet", toolCallId: "history-8:child", toolName: "start_session", status: "completed", awaitingUser: false, args: { title: "来源提议" }, displayData: { kind: "session-proposal", title: "来源提议", message: "来源的任务说明", context: "fresh", initiation: "own_initiative" } },
          { type: "tool-call", presentation: "activity", toolCallId: "history-8:browser", toolName: "browser_screenshot", status: "completed", awaitingUser: false, args: {}, displayData: { kind: "browser-page", tab_id: "gone", url: "https://example.com", title: "历史页面", screenshot: assetId } },
        ] },
    ],
  });
  await page.goto("/sessions/9");
  // 复制来的历史在切点分隔行处默认收起，展开后可读。
  const boundary = page.locator('[data-slot="fork-boundary"]');
  await expect(boundary).toContainText("复制自「已删除的来源」的对话");
  await expect(page.locator('[data-slot="turn"][data-inherited="true"]')).toHaveCount(0);
  await boundary.getByRole("button", { name: "展开" }).click();
  await expect(page.locator('[data-slot="turn"][data-inherited="true"]')).toBeVisible();
  await expect(page.locator('[data-slot="session-origin"]')).toHaveCount(0);
  await expect(page.getByRole("button", { name: "撤回" })).toHaveCount(0);
  await page.locator('[data-slot="activity-head"]').click();
  await page.locator('[data-tool-call-id="history-8:browser"] [data-slot="call-row"]').click();
  await expect(page.getByRole("img", { name: "网页截图", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /打开网页：|开始新会话|打开新会话|停止子会话|继续运行/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "在会话观测中查看本回合" })).toBeVisible();
  expect(sourceRequests).toEqual([]);
});

test("三种分叉同一种切点分隔行：复制来的历史默认收起，可展开收起，来源可点", async ({ page, request }) => {
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 8, title: "主会话" } });
  await seedState(request, 9, {
    ...parentState,
    lineage: { startedSessions: [], fork: { sourceSessionId: 8, sourceTitle: "主会话", initialLaunch: LAUNCH } },
    messages: [
      ...parentState.messages.map((message) => ({ ...message, inherited: true })),
      { id: "2", role: "user", turn: 2, inherited: false, clientMessageId: null, outcome: null, source: null, parts: [{ type: "text", text: "分叉后的新问题", status: "completed" }] },
    ],
  });
  await page.goto("/sessions/9");
  const boundary = page.locator('[data-slot="fork-boundary"]');
  await expect(boundary).toContainText("复制自「主会话」的对话");
  await expect(page.getByText("前后端一起改", { exact: true })).toHaveCount(0);
  await expect(page.getByText("分叉后的新问题", { exact: true })).toBeVisible();
  await boundary.getByRole("button", { name: "展开" }).click();
  await expect(page.getByText("前后端一起改", { exact: true })).toBeVisible();
  await expect(boundary).toContainText("以上复制自「主会话」的对话");
  // 分隔行在继承历史与自己的对话之间。
  const order = await page.evaluate(() => {
    const at = (el: Element | null) => el ? el.getBoundingClientRect().top : Number.NaN;
    const text = (t: string) => [...document.querySelectorAll("p, span, div")].find((el) => el.textContent === t) ?? null;
    return [at(text("前后端一起改")), at(document.querySelector('[data-slot="fork-boundary"]')), at(text("分叉后的新问题"))];
  });
  expect(order[0]).toBeLessThan(order[1]);
  expect(order[1]).toBeLessThan(order[2]);
  await page.screenshot({ path: test.info().outputPath("fork-boundary-open.png"), animations: "disabled" });
  await boundary.getByRole("button", { name: "收起" }).click();
  await expect(page.getByText("前后端一起改", { exact: true })).toHaveCount(0);
  await boundary.getByRole("button", { name: "主会话" }).click();
  await expect(page).toHaveURL(/\/sessions\/8$/);
});

test("继承历史共用文件、终端和错误展示，展开状态跨虚拟卸载保留", async ({ page, request }) => {
  const sourceRequests: string[] = [];
  page.on("request", req => { if (/\/sessions\/991\b/.test(req.url())) sourceRequests.push(req.url()); });
  const history: TransportState["messages"] = Array.from({ length: 100 }, (_, index) => ({
    id: `assistant-turn-${index + 1}`, role: "assistant", turn: index + 1, inherited: true, clientMessageId: null, outcome: null, source: null,
    parts: [{ type: "text", status: "completed", text: `历史说明 ${index}。${"保留背景。".repeat(30)}` }],
  }));
  await seedState(request, 9, {
    ...parentState, activity: null,
    messages: [...history, { id: "assistant-turn-101", role: "assistant", turn: 101, inherited: true, clientMessageId: null, outcome: null, source: null, parts: [
      { type: "text", text: "继承展示验收", status: "completed" },
      { type: "tool-call", presentation: "activity", toolCallId: "context-file", toolName: "read_file", status: "completed", awaitingUser: false,
        args: { path: "src/review.py" }, displayData: { kind: "read-file-meta", path: "src/review.py", file_size: 4096, line_range: { start: 12, end: 24 } } },
      { type: "tool-call", presentation: "activity", toolCallId: "context-terminal", toolName: "execute_terminal", status: "failed", awaitingUser: false,
        args: { intent: "执行验收命令", command: "printf review-output" }, displayData: { kind: "terminal-result", output: "review-output\nretained-output", command: "printf review-output", exit_code: 2 } },
      { type: "tool-call", presentation: "standalone", toolCallId: "context-draft", toolName: "propose_configuration", status: "completed", awaitingUser: false, args: {},
        displayData: { kind: "configuration-proposal", title: "历史配置提议", secrets: [], items: [{ id: "i1", type: "skill_enabled", action: "enable", scope: "system", target: "historical-helper", payload: { name: "historical-helper", enabled: true }, preview: {}, secret_slots: [] }] } },
      { type: "tool-call", presentation: "quiet", toolCallId: "context-wait", toolName: "wait_messages", status: "completed", awaitingUser: false, args: {} },
    ] }],
  });
  await page.goto("/sessions/9");
  const viewport = page.locator(".aui-thread-root .overflow-y-auto").first();
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(page.getByText("继承展示验收", { exact: true })).toBeVisible();
  const turn = page.locator('[data-slot="turn"]').filter({ hasText: "继承展示验收" });
  await turn.locator('[data-slot="activity-head"]').click();
  // 路径是行上的文字（行可能整行是按钮），打开文件走行尾的「打开」。
  const fileRow = turn.locator('[data-tool-call-id="context-file"]');
  await expect(fileRow.locator('[data-slot="call-target"]')).toContainText("review.py");
  await expect(fileRow.getByRole("button", { name: "在文件浏览器打开 src/review.py", exact: true })).toHaveCount(1);
  await expect(turn.getByText(/L12-L24/)).toBeVisible();
  await expect(turn.locator('[data-tool-call-id="context-terminal"] [data-call-status="failed"]')).toBeVisible();
  await expect(turn.locator('[data-tool-call-id="context-wait"]')).toHaveCount(0);
  // 继承来的提议不是这个会话提的：只留一行「来自来源会话」的痕迹，不能应用、不能进配置提议审阅。
  await expect(turn.locator('[data-slot="configuration-proposal-trace"]')).toContainText("来自来源会话 · 历史配置提议");
  await expect(turn.getByRole("button", { name: "应用并验证", exact: true })).toHaveCount(0);
  const terminal = turn.locator('[data-tool-call-id="context-terminal"]');
  await terminal.getByRole("button", { name: /执行验收命令/ }).click();
  await terminal.getByRole("button", { name: "查看输出", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("retained-output");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(terminal.getByRole("button", { name: "查看输出", exact: true })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("fork-inherited-tools.png"), animations: "disabled" });
  await viewport.evaluate(el => { el.scrollTop = 0; });
  await expect(turn).toHaveCount(0);
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await expect(terminal.getByRole("button", { name: "查看输出", exact: true })).toBeVisible();
  await expect(turn.locator('[data-slot="activity-head"]')).toHaveAttribute("aria-expanded", "true");
  expect(sourceRequests).toEqual([]);
});

test("按提议开出的会话：头部「由〈提议方〉开出」可点，任务说明画成任务卡、背景默认折叠", async ({ page, request }) => {
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 8, title: "主会话" } });
  await seedState(request, 9, {
    ...parentState,
    lineage: { startedSessions: [], startedBy: { sessionId: 8, title: "主会话" } },
    messages: [{
      id: "1", role: "user", turn: 1, inherited: false, clientMessageId: null, outcome: null,
      source: { sessionId: 8, name: "主会话", report: null },
      task: { title: "侧线排查", message: "查清 b.py 里 side() 的问题", context: "fresh", background: "主线已排除 a.py，只查 b.py。" },
      parts: [{ type: "text", text: "查清 b.py 里 side() 的问题\n\nBackground:\n主线已排除 a.py，只查 b.py。", status: "completed" }],
    }],
    activity: null,
  });
  await page.goto("/sessions/9");
  const header = page.locator('[data-slot="session-origin"]');
  await expect(header).toHaveText("由「主会话」开出");
  const card = page.locator('[data-slot="session-task-card"]');
  await expect(card).toContainText("侧线排查");
  await expect(card).toContainText("全新会话");
  expect((await card.boundingBox())!.width).toBeLessThanOrEqual(36 * 16 + 1);
  await expect(card).not.toContainText("主线已排除 a.py");
  await card.getByRole("button", { name: "背景" }).click();
  await expect(card).toContainText("主线已排除 a.py");
  // 任务卡取代了折叠的「来自 X」那一行。
  await expect(page.locator('[data-slot="agent-message-toggle"]')).toHaveCount(0);
  await header.getByRole("button", { name: "主会话" }).click();
  await expect(page).toHaveURL(/\/sessions\/8$/);
});
