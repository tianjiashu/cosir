import { expect, test } from "@playwright/test";

import type { TransportState } from "../../lib/assistant/contract";
import { seedState } from "./transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";

/**
 * 收起的内容不挂载：打开落定的会话时，被收起的过程（旁白、调用行）不解析、不渲染，首屏只做看得见的部分；
 * 第一次展开才挂载，之后再收起只隐藏、不卸载。守的是一类问题——「看不见的内容仍被完整渲染」，所以按结果断言：
 * 打开时任何隐藏容器里都不该有 Markdown。
 */
const LAUNCH = { modelConfigId: null, reasoningEffort: null };
const OUTCOME = { status: "completed" as const, endReason: "end", error: null, usage: null, contextWindowTotal: null };

const settled: TransportState = {
  title: "落定的会话",
  messages: [
    { id: "10", role: "user", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: "查一下登录流程", status: "completed" }] },
    {
      id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, origin: null, clientMessageId: null,
      parts: [
        { type: "text", text: "先看**入口**文件", status: "completed" },
        { type: "text", text: "再看`会话`存储", status: "completed" },
        { type: "text", text: "登录流程**没有问题**", status: "completed", finalReply: true },
      ],
      outcome: { ...OUTCOME, durationMs: 0 },
    },
  ],
  messageOffset: 0,
  activity: { modelActivity: null, turn: 1, resumable: false, ...OUTCOME, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
  queuedMessages: [], outputs: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
};

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 42, title: "落定的会话" } });
  await seedState(request, 42, settled);
});

test("打开落定的会话：收起的过程旁白不挂载，展开才挂载，再收起只隐藏", async ({ page }) => {
  await page.goto("/sessions/42");
  await expect(page.locator('[data-slot="prose-part"]:not([hidden])')).toContainText("登录流程没有问题");
  await expect(page.locator("[hidden] .aui-md")).toHaveCount(0);
  await expect(page.getByText("先看")).toHaveCount(0);

  await page.locator('[data-slot="process-head"]').click();
  await expect(page.getByText("先看入口文件")).toBeVisible();
  await expect(page.getByText("再看会话存储")).toBeVisible();

  await page.locator('[data-slot="process-head"]').click();
  await expect(page.getByText("先看入口文件")).toBeHidden();
  // 展开过的不卸载：再收起只是隐藏，再展开不必重新解析。
  await expect(page.locator("[hidden] .aui-md")).toHaveCount(2);
});
