import { expect, test, type Page } from "@playwright/test";

import type { TransportState } from "../../lib/assistant/contract";
import { seedState } from "./transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";

/**
 * `start_session` 的另开会话卡：同一回合的提议合成一张，画在回复下方，回合落定、过程收起后也常显。每行的去向只读后端
 * 事实：开出了（快照 `lineage.startedSessions`，行上是状态与「打开」）、不要了 / 已发到本会话（part 的 `proposalOutcome`）、
 * 待开始（✕ / 在这里做 / 开始）。用户要求开出的在调用里就开出了，行上标明「按你的要求开出」。
 */
const LAUNCH = { modelConfigId: null, reasoningEffort: null };
const START_ROUTE = `${origin}/sessions/9/tool-calls/call-side/start-session`;

type Proposal = { id: string; title: string; context: "fork" | "fresh"; initiation: "own_initiative" | "user_asked" };

function proposalPart({ id, title, context, initiation }: Proposal) {
  const display = {
    kind: "session-proposal", title, message: `查清 ${title} 相关的问题`, context, initiation,
    ...(context === "fresh" ? { background: "主线在重构调用方，侧线只查这一块，不改主线文件。".repeat(3) } : {}),
  };
  return { presentation: "quiet" as const, type: "tool-call" as const, awaitingUser: false, toolCallId: id, toolName: "start_session", status: "completed" as const, args: display, displayData: display };
}

function stateWith(proposals: Proposal[], startedSessions: TransportState["lineage"]["startedSessions"] = []): TransportState {
  return {
    title: "主会话",
    messages: [
      { id: "1", role: "user", turn: 1, inherited: false, clientMessageId: null, outcome: null, source: null, parts: [{ type: "text", text: "主线先做着", status: "completed" }] },
      {
        id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, clientMessageId: null, source: null,
        outcome: { status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, durationMs: 0 },
        parts: [
          { type: "text", text: "**侧线排查**：另开一个会话查侧线。", status: "completed" },
          ...proposals.map(proposalPart),
          { type: "text", text: "主线我继续做。", status: "completed", finalReply: true },
        ],
      },
    ],
    messageOffset: 0,
    activity: { modelActivity: null, turn: 1, resumable: false, status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
    queuedMessages: [], deliverables: [], lineage: { startedSessions }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
  };
}

const SIDE: Proposal = { id: "call-side", title: "侧线问题", context: "fork", initiation: "own_initiative" };
const OTHER: Proposal = { id: "call-other", title: "文档补全", context: "fresh", initiation: "own_initiative" };
const card = (page: Page) => page.locator('[data-slot="session-proposals-card"]');
const row = (page: Page, title: string) => card(page).locator('[data-slot="session-proposal-row"]').filter({ hasText: title });

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 9, title: "主会话" } });
});

test("回合落定、过程收起后卡片仍在回复下方；点「开始」开出并跳过去，回来后行上是「打开」", async ({ page, request }) => {
  await seedState(request, 9, stateWith([SIDE]));
  await page.goto("/sessions/9");
  // 过程默认收起（有最终回复），提议卡不随它收起，排在最终回复之后。
  await expect(card(page)).toBeVisible();
  await expect(page.getByText("主线我继续做。")).toBeVisible();
  const replyBox = await page.getByText("主线我继续做。").boundingBox();
  const cardBox = await card(page).boundingBox();
  expect(cardBox!.y).toBeGreaterThan(replyBox!.y);
  // 对话流卡片统一宽度上限 36rem（`--container-flow-card`），不铺满对话栏。
  expect(cardBox!.width).toBeLessThanOrEqual(36 * 16 + 1);
  await expect(row(page, "侧线问题")).toContainText("带着当前对话");

  await row(page, "侧线问题").getByRole("button", { name: "开始新会话：侧线问题" }).click();
  await expect(page).toHaveURL(/\/sessions\/10$/);
  await page.goto("/sessions/9");
  await expect(row(page, "侧线问题").getByRole("button", { name: "开始新会话：侧线问题" })).toHaveCount(0);
  await row(page, "侧线问题").getByRole("button", { name: "打开新会话：侧线问题" }).click();
  await expect(page).toHaveURL(/\/sessions\/10$/);
});

test("同一回合的两次提议合成一张卡，「全部开始」逐条开出", async ({ page, request }) => {
  await seedState(request, 9, stateWith([SIDE, OTHER]));
  await page.goto("/sessions/9");
  await expect(card(page)).toContainText("2 个新会话");
  await card(page).getByRole("button", { name: "全部开始" }).click();
  await expect(row(page, "侧线问题").getByRole("button", { name: "打开新会话：侧线问题" })).toBeVisible();
  await expect(row(page, "文档补全").getByRole("button", { name: "打开新会话：文档补全" })).toBeVisible();
  const telemetry = await (await request.get(`${origin}/__test__/telemetry`)).json();
  expect(telemetry.requestBodies.filter((body: { startSession?: boolean }) => body.startSession)).toHaveLength(2);
});

test("「全部开始」有失败时给出提示：部分失败同时报成功数，失败的行仍可单独开始", async ({ page, request }) => {
  await seedState(request, 9, stateWith([SIDE, OTHER]));
  await page.route(START_ROUTE, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "boom" }) }));
  await page.goto("/sessions/9");
  await card(page).getByRole("button", { name: "全部开始" }).click();
  await expect(row(page, "文档补全").getByRole("button", { name: "打开新会话：文档补全" })).toBeVisible();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "已开出 1 个会话" })).toBeVisible();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "1 个会话没能开出" })).toBeVisible();
  await expect(row(page, "侧线问题").getByRole("button", { name: "开始新会话：侧线问题" })).toBeEnabled();
});

test("「全部开始」全部失败时只提示失败，不报成功", async ({ page, request }) => {
  await seedState(request, 9, stateWith([SIDE, OTHER]));
  await page.route(`${origin}/sessions/9/tool-calls/*/start-session`, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "boom" }) }));
  await page.goto("/sessions/9");
  await card(page).getByRole("button", { name: "全部开始" }).click();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "2 个会话没能开出" })).toBeVisible();
  await expect(page.locator("[data-sonner-toast]").filter({ hasText: "已开出" })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "全部开始" })).toBeEnabled();
});

test("✕ 之后行收成「不再建议」；「在这里做」之后行收成「已发到本会话」，对话里不另画一条用户消息", async ({ page, request }) => {
  await seedState(request, 9, stateWith([SIDE, OTHER]));
  await page.goto("/sessions/9");
  await row(page, "侧线问题").getByRole("button", { name: "不要这个会话：侧线问题" }).click();
  await expect(row(page, "侧线问题")).toContainText("不再建议");
  await expect(row(page, "侧线问题").getByRole("button")).toHaveCount(0);

  await row(page, "文档补全").getByRole("button", { name: "在这里做：文档补全" }).click();
  await expect(row(page, "文档补全")).toContainText("已发到本会话");
  // 交给模型的那条消息不投影（规则与回归在后端 test_start_session）。
  await expect(page.getByText("在这里做：「文档补全」")).toHaveCount(0);
  // 只剩一个可开始的也没有了：表头不再给「全部开始」。
  await expect(card(page).getByRole("button", { name: "全部开始" })).toHaveCount(0);
});

test("展开预览看全文与背景（全新会话才有背景）", async ({ page, request }) => {
  await seedState(request, 9, stateWith([OTHER]));
  await page.goto("/sessions/9");
  await expect(row(page, "文档补全")).not.toContainText("背景");
  await row(page, "文档补全").getByRole("button", { name: /查清 文档补全/ }).click();
  await expect(row(page, "文档补全")).toContainText("背景");
  await expect(row(page, "文档补全")).toContainText("侧线只查这一块");
});

test("用户要求开出的：没有「开始」，行上标明按你的要求开出并可打开", async ({ page, request }) => {
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 12, title: "按要求的侧线" } });
  await seedState(request, 9, stateWith([{ id: "call-asked", title: "按要求的侧线", context: "fresh", initiation: "user_asked" }], [{ toolCallId: "call-asked", sessionId: 12 }]));
  await page.goto("/sessions/9");
  const asked = row(page, "按要求的侧线");
  await expect(asked).toContainText("按你的要求开出");
  await expect(asked.getByRole("button", { name: "开始新会话：按要求的侧线" })).toHaveCount(0);
  await asked.getByRole("button", { name: "打开新会话：按要求的侧线" }).click();
  await expect(page).toHaveURL(/\/sessions\/12$/);
});

test("提议已不可用时行上说明；其他失败可重试", async ({ page, request }) => {
  await seedState(request, 9, stateWith([SIDE]));
  await page.route(START_ROUTE, (route) => route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ detail: "boom" }) }));
  await page.goto("/sessions/9");
  const start = row(page, "侧线问题").getByRole("button", { name: "开始新会话：侧线问题" });
  await start.click();
  await expect(row(page, "侧线问题").getByRole("alert")).toHaveText("操作失败，请重试");
  await page.unroute(START_ROUTE);
  await page.route(START_ROUTE, (route) => route.fulfill({
    status: 409, contentType: "application/json",
    body: JSON.stringify({ detail: { code: "PROPOSAL_UNAVAILABLE", message: "这次提议已不可用", retryable: false } }),
  }));
  await start.click();
  await expect(row(page, "侧线问题").getByRole("alert")).toHaveText("这次提议已不可用");
  await expect(page).toHaveURL(/\/sessions\/9$/);
});
