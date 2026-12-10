import { expect, test, type Page } from "@playwright/test";

import type { TerminalApproval, TransportState } from "@/lib/assistant/contract";

import { seedState } from "./transport-fixtures";
import { toolCallPart } from "../unit/transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";

/**
 * 会话页「回到底部」说下面有什么要你注意（类别与说法同侧栏）：等你动手的是胶囊，其余是圆形加标记。
 * 守住的事：等你的卡片落在可视区外时箭头点名；点了就把那张卡带进视野；落定时你不在底部才算「没看过」，回到底部即清；
 * 无障碍名称不随状态变（其他用例靠它定位）；Run 活动时（顶部锚点生效）点一次也真正到底——库此时不重发滚动，
 * 底部几行按实测修正后会停在离底几百像素处，按钮不消失、「没看过」清不掉。
 */
const SESSION_ID = 4301;
const LAUNCH = { modelConfigId: null, reasoningEffort: null };
const DONE = { status: "completed" as const, endReason: "end", error: null, usage: null, contextWindowTotal: null, durationMs: 0 };
const APPROVAL: TerminalApproval = {
  id: "req-1", originSessionId: SESSION_ID, originTitle: "", toolCallId: "call-rm", command: "rm -v a.png b.png", shell: "/bin/zsh",
  cwd: "/tmp", intent: "删除刚才交付的临时截图", escalation: "in_sandbox",
};
const QUESTION = [{ question: "只删这 5 张，还是全部？", header: "范围", multi_select: false, options: [
  { label: "只删 5 张", description: "保留其他截图" }, { label: "全部删除", description: "清空临时目录" },
] }];

type LastReply = TransportState["messages"][number]["parts"];

/** 一段撑过好几屏的历史，最后一个回合由用例决定回复内容与活动状态。 */
function conversation(status: "running" | "suspended" | "completed" | "failed", lastParts: LastReply, approvals: TerminalApproval[] = []): TransportState {
  const messages: TransportState["messages"] = [];
  for (let index = 0; index < 12; index += 1) {
    const turn = index + 1;
    const last = index === 11;
    messages.push({ id: `u-${turn}`, role: "user", turn, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: `问题 ${turn}` }] });
    messages.push({
      id: `assistant-turn-${turn}`, role: "assistant", turn, inherited: false, origin: null, clientMessageId: null,
      outcome: last ? (status === "completed" ? DONE : status === "failed" ? { ...DONE, status: "failed", endReason: null, error: { code: "model_error", message: "上游 500" } } : null) : DONE,
      parts: last ? lastParts : [{ type: "text", text: `第 ${turn} 轮回答。${"撑开高度的说明文字。".repeat(60)}`, finalReply: true }],
    } as TransportState["messages"][number]);
  }
  return {
    title: "提醒", messages, messageOffset: 0, queuedMessages: [], outputs: [], lineage: { startedSessions: [] },
    activity: { modelActivity: null, turn: 12, status, resumable: status === "failed", endReason: null, error: null, usage: null, contextWindowTotal: null, launch: LAUNCH, startedAt: new Date().toISOString() },
    terminal: { permissionMode: "request_approval", sessions: [], approvals }, background: { tasks: [], foregroundWaits: [] },
  };
}

const RUNNING_TEXT: LastReply = [{ type: "text", text: "正在输出的回复", status: "running" }];
const FINAL_TEXT: LastReply = [{ type: "text", text: "已删除 5 张截图", finalReply: true }];

function toBottom(page: Page) {
  return page.getByRole("button", { name: "回到底部", exact: true });
}

/** 胶囊上的可见文字（按钮里另有给读屏的「回到底部」）。 */
function pillLabel(page: Page) {
  return toBottom(page).locator('[data-slot="attention-label"]');
}

async function scrollAwayFromBottom(page: Page) {
  await page.locator(".aui-thread-root .overflow-y-auto").first().evaluate((el) => { el.scrollTop = 0; });
  await expect(toBottom(page)).toBeEnabled();
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "提醒" } });
  await page.addInitScript(() => window.localStorage.clear());
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("待审批：可视区外点名为胶囊，点了批准卡进入视野", async ({ page, request }) => {
  await seedState(request, SESSION_ID, conversation("suspended", RUNNING_TEXT, [APPROVAL]));
  await page.goto(`/sessions/${SESSION_ID}`);
  await scrollAwayFromBottom(page);
  const button = toBottom(page);
  await expect(button).toHaveAttribute("data-attention", "approval");
  await expect(pillLabel(page)).toHaveText("待审批");
  await expect(button).toHaveAttribute("aria-description", "待审批");
  await button.click({ scroll: "none" });
  await expect(page.getByRole("region", { name: "终端执行批准" })).toBeInViewport();
  await expect(button).toBeDisabled();
  const viewport = page.locator(".aui-thread-root .overflow-y-auto").first();
  expect(await viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(3);
});

test("待回答：提问卡在可视区外时点名，待审批同时存在时让位给待审批", async ({ page, request }) => {
  const asking: LastReply = [toolCallPart("call-ask", "ask_user", {
    presentation: "standalone", args: { questions: QUESTION }, status: "pending", awaitingUser: true,
    displayData: { kind: "user-question", questions: QUESTION },
  })];
  await seedState(request, SESSION_ID, conversation("suspended", asking));
  await page.goto(`/sessions/${SESSION_ID}`);
  await scrollAwayFromBottom(page);
  await expect(toBottom(page)).toHaveAttribute("data-attention", "answer");
  await expect(pillLabel(page)).toHaveText("待回答");

  await seedState(request, SESSION_ID, conversation("suspended", asking, [APPROVAL, { ...APPROVAL, id: "req-2", toolCallId: "call-rm-2" }]));
  await expect(toBottom(page)).toHaveAttribute("data-attention", "approval");
  await expect(pillLabel(page)).toHaveText("待审批 · 2");
});

test("进行中是圆形右上角的呼吸点；落定时不在底部记为没看过，回到底部即清", async ({ page, request }) => {
  await seedState(request, SESSION_ID, conversation("running", RUNNING_TEXT));
  await page.goto(`/sessions/${SESSION_ID}`);
  await scrollAwayFromBottom(page);
  await expect(toBottom(page)).toHaveAttribute("data-attention", "working");
  await expect(toBottom(page).locator("[data-activity-pulse]")).toHaveCount(1);
  await expect(pillLabel(page)).toHaveCount(0);

  // 挂起等后台结果是等待中：下面不会冒出新东西，按钮上不压标记。
  await seedState(request, SESSION_ID, conversation("suspended", RUNNING_TEXT));
  await expect(toBottom(page)).toHaveAttribute("data-attention", "waiting");
  await expect(toBottom(page).locator("[data-activity-pulse]")).toHaveCount(0);

  await seedState(request, SESSION_ID, conversation("completed", FINAL_TEXT));
  await expect(toBottom(page)).toHaveAttribute("data-attention", "unread");
  await expect(toBottom(page)).toHaveAttribute("aria-description", "有新结果");
  await toBottom(page).click({ scroll: "none" });
  await expect(toBottom(page)).toBeDisabled();
  await scrollAwayFromBottom(page);
  await expect(toBottom(page)).not.toHaveAttribute("data-attention", /.*/);
});

test("运行失败时不在底部是红点；打开时已经落定的会话不提醒", async ({ page, request }) => {
  await seedState(request, SESSION_ID, conversation("running", RUNNING_TEXT));
  await page.goto(`/sessions/${SESSION_ID}`);
  await scrollAwayFromBottom(page);
  await seedState(request, SESSION_ID, conversation("failed", RUNNING_TEXT));
  await expect(toBottom(page)).toHaveAttribute("data-attention", "failed");
  await expect(toBottom(page)).toHaveAttribute("aria-description", "运行失败");

  await page.reload();
  await scrollAwayFromBottom(page);
  await expect(toBottom(page)).not.toHaveAttribute("data-attention", /.*/);
});
