import { expect, test, type Page } from "@playwright/test";

import type { TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN as origin } from "./e2e-env";

/**
 * 流式淡入的挂载基线：打开一个正在输出的会话时，已经写好的字直接显示，只有之后新到的字淡入；切走再回来同样
 * 不重放。动画进度存在组件实例里，没有基线时每次重挂都会把整段已写好的回复逐字重新淡入（看起来像重新加载）。
 */
const LAUNCH = { modelConfigId: null, reasoningEffort: null };
const EXISTING = "这是已经写好的一段回复，打开会话时应当直接显示，而不是逐字重新淡入。".repeat(3);

const running: TransportState = {
  title: "运行中的会话",
  messages: [
    { id: "10", role: "user", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: "写一段说明", status: "completed" }] },
    { id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: EXISTING, status: "running" }] },
  ],
  messageOffset: 0,
  activity: { modelActivity: null, turn: 1, resumable: false, status: "running", endReason: null, error: null, usage: null, contextWindowTotal: null, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
  queuedMessages: [], outputs: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
};

/** 回复正文里逐字淡入的 span：按时长分成「直接显示」与「淡入」两组，各取它们拼起来的文字。 */
async function revealSpans(page: Page): Promise<{ shown: string; fading: string }> {
  return page.locator('[data-slot="prose-part"] .aui-md').first().evaluate((root) => {
    let shown = "", fading = "";
    for (const span of root.querySelectorAll<HTMLElement>("[data-sd-animate]")) {
      if (span.style.getPropertyValue("--sd-duration").trim() === "0ms") shown += span.textContent;
      else fading += span.textContent;
    }
    return { shown, fading };
  });
}

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 9, title: "另一个会话" } });
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 42, title: "运行中的会话" } });
  // hold：登记一个不推进的执行者，attach 时模拟后端不会把运行中的回合续跑成 resumed response。
  await request.post(`${origin}/__test__/seed-state`, { data: { sessionId: 42, hold: true, state: running } });
});

test("打开正在输出的会话：已写好的字直接显示，之后新到的字才淡入", async ({ page, request }) => {
  await page.goto("/sessions/42");
  await expect(page.locator('[data-slot="prose-part"]').first()).toContainText("已经写好的一段回复");
  const opened = await revealSpans(page);
  expect(opened.fading).toBe("");
  expect(opened.shown.replace(/\s/g, "")).toBe(EXISTING.replace(/\s/g, ""));

  await request.post(`${origin}/__test__/append-text`, { data: { sessionId: 42, messageIndex: 1, partIndex: 0, text: "新到的字" } });
  await expect(page.locator('[data-slot="prose-part"]').first()).toContainText("新到的字");
  await expect.poll(async () => (await revealSpans(page)).fading).toBe("新到的字");
});

/** 应用内切换会话（不刷新页面）：会话页按 sessionId 重挂，与点侧栏同一条路径。 */
async function switchSession(page: Page, sessionId: number): Promise<void> {
  await page.evaluate((id) => {
    history.pushState({}, "", `/sessions/${id}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, sessionId);
}

test("切走再回来：已经显示过的字不重新淡入", async ({ page }) => {
  await page.goto("/sessions/42");
  await expect(page.locator('[data-slot="prose-part"]').first()).toContainText("已经写好的一段回复");
  await switchSession(page, 9);
  await expect(page.locator('[data-slot="prose-part"]')).toHaveCount(0);
  await switchSession(page, 42);
  await expect(page.locator('[data-slot="prose-part"]').first()).toContainText("已经写好的一段回复");
  expect((await revealSpans(page)).fading).toBe("");
});
