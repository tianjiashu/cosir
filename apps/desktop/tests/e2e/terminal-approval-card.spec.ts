import { expect, test, type APIRequestContext } from "@playwright/test";

import { toolCallPart } from "../unit/transport-fixtures";
import { seedState, type FixtureState } from "./transport-fixtures";
import { API_ORIGIN as origin, OUTPUT_DIR } from "./e2e-env";

/**
 * 终端审批卡：停在审批上的命令在它自己的位置就地画成卡片，与提问卡同一套外框；意图作标题、命令照原样，复制悬停才出现；
 * 允许后回到活动段里执行，拒绝后收成一行；已失效（409）时不报错。模拟后端与真实后端一致：决定经通用的调用决定入口。
 */

const SESSION_ID = 42;
const OWN = {
  command: "npm install && npm test -- --reporter=dot", shell: "/bin/zsh",
  cwd: "/Users/demo/projects/cosir/apps/desktop", intent: "安装依赖并运行测试", escalation: "in_sandbox",
};
const UNBOXED = { command: "npx playwright install chromium", shell: "/bin/zsh", cwd: "/Users/demo/projects/cosir", intent: "", escalation: "no_sandbox" };

const held = (id: string, approval: typeof OWN) => toolCallPart(id, "execute_terminal", {
  args: { command: approval.command, intent: approval.intent }, status: "pending", awaitingUser: true,
  displayData: { kind: "terminal-approval", ...approval },
});

function state(parts: FixtureState["messages"][number]["parts"]): FixtureState {
  return {
    title: "审批",
    messages: [
      { id: "u-1", role: "user", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null,
        parts: [{ type: "text", text: "装一下依赖然后跑测试", status: "completed" }] },
      { id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts },
    ],
    messageOffset: 0,
    activity: { modelActivity: null, turn: 1, resumable: false, status: "suspended", endReason: null, error: null, launch: { modelConfigId: "demo/demo-model", reasoningEffort: null }, startedAt: "2026-10-27T00:00:00.000Z" },
    queuedMessages: [],
    contextUsage: null, outputs: [], lineage: { startedSessions: [] },
    terminal: { permissionMode: "request_approval", sessions: [] }, background: { tasks: [], foregroundWaits: [] },
  };
}

async function decisions(request: APIRequestContext) {
  const telemetry = await (await request.get(`${origin}/__test__/telemetry`)).json() as { requestBodies: Array<Record<string, unknown>> };
  return telemetry.requestBodies.filter((body) => body.decision !== undefined);
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "审批" } });
  await page.addInitScript(() => window.localStorage.clear());
});

test("审批卡：页头说要多给的权限、意图作标题、命令原样，复制悬停才出现，允许后收成一行并执行", async ({ page, request }) => {
  await seedState(request, SESSION_ID, state([held("call-own", OWN), held("call-unboxed", UNBOXED)]));
  await page.goto(`/sessions/${SESSION_ID}`);
  const cards = page.getByRole("region", { name: "终端命令审批" });
  await expect(cards).toHaveCount(2);
  const own = cards.first();

  // 与提问卡同一外框，画在调用自己的位置上。
  await expect(own).toHaveAttribute("data-slot", "awaiting-card");
  await expect(page.locator('[data-tool-call-id="call-own"]').getByRole("region")).toHaveCount(1);
  await expect(own.getByText("安装依赖并运行测试", { exact: true })).toBeVisible();
  await expect(own.locator("pre")).toHaveText(OWN.command);
  await expect(own.getByText("联网 · 写工作区外", { exact: true })).toBeVisible();
  // 不进沙箱是另一档：照实说「完全访问」，不能沿用沙箱内的说法。没有意图时标题兜底。
  const unboxed = cards.nth(1);
  await expect(unboxed.getByText("完全访问（不进沙箱）", { exact: true })).toBeVisible();
  await expect(unboxed.getByText("运行一条命令", { exact: true })).toBeVisible();
  // 完整说明只在提示里，不常驻占版面。
  await expect(own.getByText(/可写你有权限的任何位置/)).toHaveCount(0);

  // 复制悬停命令块才出现。
  const copy = own.getByRole("button", { name: "复制命令" });
  await expect(copy).toHaveCSS("opacity", "0");
  await own.locator("pre").hover();
  await expect(copy).toHaveCSS("opacity", "1");

  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await own.screenshot({ path: `${OUTPUT_DIR}/terminal-approval-card-${scheme}.png`, animations: "disabled" });
    await unboxed.screenshot({ path: `${OUTPUT_DIR}/terminal-approval-card-no-sandbox-${scheme}.png`, animations: "disabled" });
  }

  await own.getByRole("button", { name: "允许一次" }).click();
  await expect(cards).toHaveCount(1);
  expect(await decisions(request)).toEqual([{ decision: "approve", sessionId: SESSION_ID, toolCallId: "call-own" }]);
  // 回到活动段：正在执行的命令由那一行说。
  await expect(page.getByText(OWN.intent, { exact: true })).toBeVisible();
});

test("拒绝后收成一行写「已拒绝」，展开仍看得到是哪条命令", async ({ page, request }) => {
  await seedState(request, SESSION_ID, state([held("call-own", OWN)]));
  await page.goto(`/sessions/${SESSION_ID}`);
  const card = page.getByRole("region", { name: "终端命令审批" });
  await card.getByRole("button", { name: "拒绝" }).click();
  await expect(card).toHaveCount(0);
  expect(await decisions(request)).toEqual([{ decision: "reject", sessionId: SESSION_ID, toolCallId: "call-own" }]);
  const row = page.locator('[data-tool-call-id="call-own"]');
  await page.getByRole("button", { name: "展开工具记录与操作" }).click();
  await expect(row).toContainText("已拒绝");
  await row.locator('[data-slot="call-row"]').click();
  await expect(row.locator("pre")).toHaveText(OWN.command);
});

test("审批已失效（409）：不报错，按钮恢复可点", async ({ page, request }) => {
  await seedState(request, SESSION_ID, state([held("call-own", OWN)]));
  await page.goto(`/sessions/${SESSION_ID}`);
  const card = page.getByRole("region", { name: "终端命令审批" });
  await expect(card).toBeVisible();
  // 模拟审批已作废而推送还没到：后端已不认这条请求。
  await page.route(`**/sessions/${SESSION_ID}/tool-calls/call-own/decision`, (route) =>
    route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ detail: { code: "DECISION_NOT_AWAITED", message: "该操作已不在等待决定，请刷新后重试", retryable: false } }) }));
  await card.getByRole("button", { name: "拒绝" }).click();
  await expect(card.getByRole("button", { name: "拒绝" })).toBeEnabled();
  await expect(page.getByText("无法提交审批")).toHaveCount(0);
});

test("决定请求一直不返回：超时后按结果未知结算，按钮恢复可点、可以重试", async ({ page, request }) => {
  await seedState(request, SESSION_ID, state([held("call-own", OWN)]));
  await page.goto(`/sessions/${SESSION_ID}`);
  await page.clock.install();
  // 后端收到请求却一直不回：槽位命令必须有时限，否则按钮永远锁住。
  await page.route(`**/sessions/${SESSION_ID}/tool-calls/call-own/decision`, () => {});
  const card = page.getByRole("region", { name: "终端命令审批" });
  await card.getByRole("button", { name: "拒绝" }).click();
  await expect(card.getByRole("button", { name: "提交中…" })).toBeDisabled();
  await page.clock.fastForward(16_000);
  await expect(card.getByRole("button", { name: "拒绝" })).toBeEnabled();
  await expect(card.getByRole("button", { name: "允许一次" })).toBeEnabled();
});
