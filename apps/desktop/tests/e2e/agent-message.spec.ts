import { expect, test } from "@playwright/test";

import type { TransportState } from "../../lib/assistant/contract";
import { seedState } from "./transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";

const LAUNCH = { modelConfigId: null, reasoningEffort: null };

/** 子 Agent 的一个回合：任务说明是委派方交代的工作，画成用户气泡、上方说明由谁委派。 */
const snapshot: TransportState = {
  title: "子会话",
  messages: [
    {
      id: "11", role: "user", turn: 1, inherited: false, origin: { sessionId: 9, name: "主会话", relation: "delegated" }, clientMessageId: null, outcome: null,
      parts: [{ type: "text", text: "请检查登录流程", status: "completed" }],
    },
    {
      id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, origin: null, clientMessageId: null,
      parts: [{ type: "text", text: "检查完毕", status: "completed" }],
      outcome: { status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, durationMs: 0 },
    },
  ],
  messageOffset: 0,
  activity: {modelActivity: null, turn: 1, resumable: false, status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
  queuedMessages: [], outputs: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
};

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 9, title: "主会话" } });
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 42, title: "子会话" } });
  await seedState(request, 42, snapshot);
});

test("途中来信不切开回复、不随过程收起：只有一个标题和脚注，来信行始终可见", async ({ page, request }) => {
  await seedState(request, 42, {
    ...snapshot,
    messages: [
      { id: "10", role: "user", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: "检查登录", status: "completed" }] },
      {
        id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, origin: null, clientMessageId: null,
        parts: [
          { type: "text", text: "先看入口", status: "completed" },
          { type: "agent-message", id: "11", text: "顺便看注册", source: { sessionId: 9, name: "主会话", report: null } },
          { type: "text", text: "都检查完了", status: "completed", finalReply: true },
        ],
        outcome: snapshot.messages[1].outcome,
      },
    ],
  });
  await page.goto("/sessions/42");
  await expect(page.locator('[data-slot="turn"]')).toHaveCount(1);
  const letter = page.locator('[data-slot="agent-message-toggle"]');
  // 过程默认收起（有最终回复），来信照样看得见：它是别人交来的结论，不是这一回合的工作过程。
  await expect(page.getByText("先看入口")).toBeHidden();
  await expect(letter).toContainText("来自 主会话");
  await expect(letter).not.toContainText("顺便看注册");
  await letter.click();
  await expect(page.locator('[data-slot="agent-message-body"]')).toContainText("顺便看注册");
  await expect(page.getByRole("button", { name: "撤回" })).toHaveCount(0);
});

test("来信开出的回合：相邻的几封收成一组，组头说几封、来自谁、几个失败，展开逐封列出", async ({ page, request }) => {
  const report = (id: string, name: string, status: "completed" | "failed") =>
    ({ type: "agent-message" as const, id, text: `${name} 的结论`, source: { sessionId: Number(id), name, report: { status, ending: "final" as const } } });
  await seedState(request, 42, {
    ...snapshot,
    messages: [
      ...snapshot.messages,
      {
        id: "assistant-turn-2", role: "assistant", turn: 2, inherited: false, origin: null, clientMessageId: null,
        parts: [report("21", "前端", "completed"), report("22", "后端", "failed"), { type: "text", text: "两边都回来了", status: "completed", finalReply: true }],
        outcome: snapshot.messages[1].outcome,
      },
    ],
    activity: { ...snapshot.activity!, turn: 2 },
  });
  await page.goto("/sessions/42");
  const head = page.locator('[data-slot="agent-message-group-head"]');
  await expect(head).toHaveText(/2 封来信 · 来自 前端、后端.*1 个失败/);
  // 回复开头不是用户气泡：来信回合没有 user 消息。
  await expect(page.locator('[data-role="user"]')).toHaveCount(1);
  const rows = page.locator('[data-slot="agent-message-group-rows"]');
  await expect(rows).toBeHidden();
  await head.click();
  await expect(rows.locator('[data-slot="agent-message-toggle"]')).toHaveCount(2);
  await expect(rows.locator('[data-slot="agent-message-toggle"]').nth(1)).toContainText("· 失败");
  await page.screenshot({ path: test.info().outputPath("agent-message-group.png"), animations: "disabled" });
});

test("主人交代的工作是用户气泡：上方说明由谁委派、可跳到来源，不可撤回", async ({ page }) => {
  await page.goto("/sessions/42");
  const bubble = page.locator('[data-role="user"]');
  await expect(bubble).toContainText("请检查登录流程");
  await expect(bubble.locator('[data-slot="input-origin"]')).toHaveText("由主会话委派");
  await expect(page.locator('[data-slot="agent-message-toggle"]')).toHaveCount(0);
  // 它是最新一条 user 消息、Session 已停下：用户亲手打的此时可撤回，它不行。
  await bubble.hover();
  await expect(page.getByRole("button", { name: "撤回" })).toHaveCount(0);

  await bubble.getByRole("button", { name: "主会话" }).click();
  await expect(page).toHaveURL(/\/sessions\/9$/);
});
