import { expect, test, type Page } from "@playwright/test";

import { callTool, messageText, RealConversationBackend, type ModelRequest, type ModelScript } from "./real-conversation-backend";

/**
 * 真实集成：委派子 Agent 与会话间消息，从页面一路走到真实后端与脚本模型。主会话委派一个子 Agent（它停在模型里），
 * 用户让主会话读它的进展、再给它补一句；放行后子 Agent 先交结论、再处理补充，每次落定都汇报回主会话。截图存进测试输出
 * 目录，供人工检查各处渲染：委派行、读取 / 发消息行、子会话在看板里收到的任务与补充、主会话收到的汇报。
 */

const CHILD_TASK = "CHILD-TASK";
const FOLLOW_UP = "FOLLOW-UP";
const STOP_CASE = "STOP-PARENT";
const STOP_CHILD = "STOP-CHILD-TASK";

let childGate = gate(true);
// 停止场景：父会话委派后停在模型里（等用户停止），子 Agent 停在模型里（等用例放行）。
let parentHold = gate(true);
let stopChildGate = gate(true);
function gate(open = false): { promise: Promise<void>; open: () => void } {
  let release = () => {};
  const promise = open ? Promise.resolve() : new Promise<void>((resolve) => { release = resolve; });
  return { promise, open: () => release() };
}

/** 委派结果里的子会话 id（模型只能从工具结果里知道它）。 */
function childSessionId(raw: ModelRequest): number {
  const found = raw.messages.map(messageText).join("\n").match(/"child_session_id":(\d+)/);
  if (!found) throw new Error("委派结果里没有子会话 id");
  return Number(found[1]);
}

const script: ModelScript = ({ input, toolResults, tools, raw }) => {
  // 停止场景：用户停止父会话后，子 Agent 的汇报不该把它拉起来；用户再开口时一并收下。
  if (input.includes(STOP_CHILD)) return { content: "子结论：`d.py` 没问题。", hold: stopChildGate.promise };
  if (input.includes("继续汇总"))
    return { content: raw.messages.map(messageText).join("\n").includes("子结论") ? "汇总：已读到侧线汇报。" : "汇总：没读到汇报。" };
  if (input.includes(STOP_CASE))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "reviewer", agent_name: "停止侧线", message: `${STOP_CHILD} 看 d.py。` })
      ?? { content: "（不会说完）", hold: parentHold.promise };
  if (input.includes("<agent_message") && raw.messages.map(messageText).join("\n").includes(STOP_CHILD))
    return { content: "父会话被汇报拉起来了（不该发生）。" };
  // 子 Agent：先认补充（它的历史里也有任务说明），再认任务。
  if (input.includes(FOLLOW_UP)) return { content: "补充：`c.py` 也看过了，同样把返回值当成了布尔值。" };
  if (input.includes(CHILD_TASK)) return { content: "审查结论：`b.py` 的 `side()` 恒返回 1，调用方当成了布尔值。", hold: childGate.promise };
  // 主会话：汇报到达。
  if (input.includes("<agent_message")) return { content: "收到侧线审查员的汇报：问题在 `b.py`。" };
  if (input.includes("委派"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "reviewer", agent_name: "侧线审查员", message: `${CHILD_TASK} 审查 b.py 的 side()，结论写清证据位置。` })
      ?? { content: "已经委派给侧线审查员，结论回来后告诉你。" };
  if (input.includes("进展"))
    return callTool(tools, toolResults, "session_read", { session_id: childSessionId(raw) }) ?? { content: "侧线审查员还在查。" };
  if (input.includes("补一句"))
    return callTool(tools, toolResults, "session_send", { session_id: childSessionId(raw), message: `${FOLLOW_UP} 顺便看看 c.py 有没有同样的问题。` })
      ?? { content: "已经把补充发给侧线审查员。" };
  return { content: "好的。" };
};

const backend = new RealConversationBackend();

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.beforeAll(async () => {
  await backend.start(script, {
    childAgents: [{
      agent_id: "reviewer", role: "审查员", description: "只读审查一处代码并交回结论",
      system_prompt: "你是只读的代码审查员：读代码、交回结论，不改文件。", allowed_tools: ["read_file", "find_files", "search_content"],
    }],
  });
});

test.afterAll(async () => {
  await backend.stop();
});

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await backend.route(page);
});

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: test.info().outputPath(`${name}.png`), animations: "disabled" });
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("消息输入").fill(text);
  await page.getByRole("button", { name: "发送", exact: true }).click();
}

/** 展开所有收起的过程，截图看得到调用行。 */
async function expandAll(page: Page): Promise<void> {
  const collapsed = page.getByRole("button", { name: /展开过程/ });
  // 展开一个后标签变成「收起过程」，所以每次都点剩下的第一个。
  for (let guard = 0; guard < 10 && await collapsed.count(); guard++) await collapsed.first().click();
}

test("委派、读取、补充消息与汇报：各处渲染", async ({ page }) => {
  const parent = await backend.unstartedSession();
  await page.goto(`/sessions/${parent}`);
  childGate = gate();

  await send(page, "委派一个子 Agent 去查侧线");
  await expect(page.getByText("已经委派给侧线审查员")).toBeVisible({ timeout: 30_000 });
  await expandAll(page);
  await expect(page.locator("[data-tool-call-id]").filter({ hasText: "侧线审查员" }).first()).toBeVisible();
  await shot(page, "d1-parent-delegated-child-running");

  await send(page, "看看它的进展");
  await expect(page.getByText("侧线审查员还在查。")).toBeVisible({ timeout: 30_000 });
  await send(page, "给它补一句");
  await expect(page.getByText("已经把补充发给侧线审查员。")).toBeVisible({ timeout: 30_000 });
  await expandAll(page);
  await shot(page, "d2-parent-read-and-send");

  // 侧栏点子 Agent 直接进它的子会话详情：它收到的任务说明与补充消息。
  await page.getByRole("region", { name: "后台任务" }).locator('[data-kind="session"]').filter({ hasText: "侧线审查员" }).getByRole("button", { name: "侧线审查员" }).click();
  const dock = page.getByRole("complementary", { name: "右侧面板" });
  await expect(dock.locator('[data-slot="board-child-header"]')).toContainText("侧线审查员");
  await expect(dock.locator('[data-role="user"]').first()).toBeVisible();
  await expect(dock.locator('[data-slot="input-origin"]')).toHaveCount(0);
  await shot(page, "d3-board-child-running");

  childGate.open();
  await expect(page.getByText("收到侧线审查员的汇报", { exact: false }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("补充：", { exact: false })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  await shot(page, "d4-reports-arrived");
  // 相邻的汇报收成一组：先展开组，再展开最后一封。
  const groups = page.locator('main [data-slot="agent-message-group-head"]');
  if (await groups.count()) await groups.last().click();
  const toggles = page.locator('main [data-slot="agent-message-toggle"]');
  await toggles.last().click();
  await shot(page, "d5-report-expanded");
});

test("用户停止父会话后，子 Agent 的汇报扣着等用户开口（行上不另说明）；再开口时一并收下", async ({ page }) => {
  const parent = await backend.unstartedSession();
  await page.goto(`/sessions/${parent}`);
  parentHold = gate();
  stopChildGate = gate();

  await send(page, `${STOP_CASE} 开一个子 Agent`);
  await expect(page.locator("[data-tool-call-id]").filter({ hasText: "停止侧线" }).first()).toBeVisible({ timeout: 30_000 });
  const stop = page.getByRole("button", { name: "停止", exact: true });
  await stop.click();
  // 停止在检查点生效：放行停在模型里的那次请求，Run 才落到「已停止」。
  parentHold.open();
  await expect(stop).toHaveCount(0, { timeout: 30_000 });

  stopChildGate.open();
  // 先等后端事实：汇报进了父会话队列，父会话只有那一个被停止的 Run。
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  expect((await backend.runs(parent)).map((r) => [r.status, r.end_reason])).toEqual([["cancelled", "user_cancelled"]]);
  const waiting = page.locator('[data-role="agent-message"][data-waiting]');
  await expect(waiting).toContainText("来自 停止侧线", { timeout: 30_000 });
  await expect(waiting).not.toContainText("等待");
  await page.waitForTimeout(1500);
  await expect(page.getByText("父会话被汇报拉起来了")).toHaveCount(0);
  await shot(page, "s1-report-held-after-user-stop");

  await send(page, "继续汇总");
  await expect(page.getByText("汇总：已读到侧线汇报。")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-role="agent-message"][data-waiting]')).toHaveCount(0);
  await shot(page, "s2-report-taken-with-next-message");
});

test("后台任务看板：委派出去的子 Agent 与命令同列；侧栏只做摘要，时间线委派行点击进看板定位，点行进子会话详情、能停", async ({ page }) => {
  const parent = await backend.unstartedSession();
  await page.goto(`/sessions/${parent}`);
  childGate = gate();

  await send(page, "委派一个子 Agent 去查侧线");
  await expect(page.getByText("已经委派给侧线审查员")).toBeVisible({ timeout: 30_000 });
  const card = page.getByRole("region", { name: "后台任务" });
  const cardRow = card.locator('[data-background-task][data-kind="session"]').filter({ hasText: "侧线审查员" });
  // ★ 子 Agent 进了侧栏摘要，运行中、带停止按钮。
  await expect(cardRow).toBeVisible({ timeout: 30_000 });
  await expect(cardRow).toHaveAttribute("data-status", "running");
  // 页头角标把子 Agent 算进运行数（卡片展开时标题行不显示摘要）。
  await expect(page.getByRole("button", { name: /1 个后台任务运行中/ }).first()).toBeVisible();
  await shot(page, "b1-board-lists-delegated-child");

  // ★ 时间线里的委派行只留一行，点它直接进看板里这个子 Agent 的子会话详情；行上不再有「打开」「停止」。
  await expandAll(page);
  const delegationRow = page.locator("main [data-tool-call-id]").filter({ hasText: "侧线审查员" }).first();
  await expect(delegationRow.getByRole("button", { name: /打开子 Agent|停止/ })).toHaveCount(0);
  const childId = Number(await cardRow.getAttribute("data-session-id"));
  await delegationRow.getByRole("button", { name: /在后台任务中查看/ }).click();
  const dock = page.getByRole("complementary", { name: "右侧面板" });
  const childRow = dock.locator('[data-background-task][data-kind="session"]').filter({ hasText: "侧线审查员" });
  // ★ 子会话详情：头部带状态与模型，下面是过程。
  const header = dock.locator('[data-slot="board-child-header"]');
  await expect(header).toContainText("侧线审查员");
  await expect(dock.locator('[data-role="user"]').first()).toBeVisible();
  await expect(dock.locator('[data-slot="input-origin"]')).toHaveCount(0);
  await shot(page, "b2-board-opened-child");

  // ★ 子会话详情头部的停止按会话停止子 Agent。
  const cancelled = page.waitForResponse((response) => response.url().endsWith(`/sessions/${childId}/cancel`));
  await header.getByRole("button", { name: "停止子 Agent" }).click();
  expect((await cancelled).status()).toBe(202);
  // 停止在检查点生效：放行停在模型里的那次请求，子 Agent 的 Run 才落到「已停止」。
  childGate.open();
  await expect.poll(async () => (await backend.runs(childId)).at(-1)?.status, { timeout: 30_000 }).toBe("cancelled");
  // 返回列表：停下的子 Agent 在「已结束」一段，侧栏收成「1 已结束」。
  await header.getByRole("button", { name: "返回后台任务" }).click();
  await expect(childRow).toHaveAttribute("data-status", "cancelled", { timeout: 30_000 });
  // 右侧面板展开时侧栏改成浮层、默认收着：点开再看。
  if (!await card.isVisible()) await page.getByRole("button", { name: /^会话侧栏/ }).first().click();
  await expect(card.getByRole("button", { name: /1 已结束/ })).toBeVisible();
  await shot(page, "b3-board-child-stopped");
});
