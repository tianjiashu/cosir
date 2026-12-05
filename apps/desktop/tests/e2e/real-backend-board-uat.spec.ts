import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { expect, test, type Locator, type Page } from "@playwright/test";

import { callTool, messageText, RealConversationBackend, type ModelRequest, type ModelScript } from "./real-conversation-backend";

/**
 * 后台任务看板的验收（UAT）：真实后端 + 真实 Terminal Worker + 脚本化模型，按测试计划逐场景走一遍，每个检查点截图到
 * `test-results/board-uat/`，结论写进同目录的 `notes.json`，由报告页汇总。后台命令写成「工作区里出现 gate 文件才结束」，
 * 用例 touch 文件即放行；每个用例用自己的 gate 名，互不干扰。
 */

const SHOTS = path.resolve("test-results/board-uat");
const notes: { id: string; title: string; expected: string; observed: string }[] = [];

function gate(): { promise: Promise<void>; open: () => void } {
  let release = () => {};
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, open: () => release() };
}

const holds = new Map<string, { promise: Promise<void>; open: () => void }>();
function hold(name: string) {
  if (!holds.has(name)) holds.set(name, gate());
  return holds.get(name)!;
}

const waitFor = (file: string) => `until [ -f ${file} ]; do sleep 0.1; done; echo ${file} done`;
const background = (file: string) => ({ intent: `等 ${file}`, command: waitFor(file), background: true });
const tag = (input: string, marker: string) => input.match(new RegExp(`${marker}:([\\w-]+)`))?.[1] ?? null;

function childIdIn(raw: ModelRequest): number {
  const found = raw.messages.map(messageText).join("\n").match(/"child_session_id":(\d+)/g);
  if (!found) throw new Error("没有子会话 id");
  return Number(found.at(-1)!.match(/(\d+)/)![1]);
}

const script: ModelScript = ({ input, toolResults, tools, raw }) => {
  // ── 子会话（任务说明里带标记） ──
  let g = tag(input, "UAT-RUNNER-HOLD");
  if (g) return callTool(tools, toolResults, "execute_terminal", background(g)) ?? { content: "跑命令子：命令在后台，我还在忙。", hold: hold(g).promise };
  g = tag(input, "UAT-RUNNER");
  if (g) return callTool(tools, toolResults, "execute_terminal", background(g)) ?? { content: "跑命令：命令在后台。" };
  g = tag(input, "UAT-FAILER");
  if (g) return { content: "", fail: 500 };
  g = tag(input, "UAT-ESCALATE");
  if (g) return callTool(tools, toolResults, "execute_terminal", { intent: "提权跑一条命令", command: "echo escalated", escalation: "in_sandbox" }) ?? { content: "提权子：做完了。" };
  g = tag(input, "UAT-LEAD");
  if (g) return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "跑命令孙", message: `UAT-RUNNER:${g} 跑一条后台命令` })
    ?? { content: "带队子：先交一版，孙会话的命令还在跑。" };
  if (input.includes("UAT-FOLLOW")) return { content: "审查子：补充也看过了。" };
  g = tag(input, "UAT-REVIEWER");
  if (g) return { content: "审查子：结论是 b.py 有问题。", hold: hold(g).promise };

  // ── 父会话 ──
  g = tag(input, "UAT-OWN-HOLD");
  if (g) return callTool(tools, toolResults, "execute_terminal", background(g)) ?? { content: "父：后台命令已起，我还在想。", hold: hold(g).promise };
  g = tag(input, "UAT-OWN");
  if (g) return callTool(tools, toolResults, "execute_terminal", background(g)) ?? { content: `父：已在后台跑 ${g}。` };
  g = tag(input, "UAT-CHILD-HOLD");
  if (g) return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "跑命令子", message: `UAT-RUNNER-HOLD:${g} 跑命令并继续忙` }) ?? { content: "父：委派了跑命令子。" };
  g = tag(input, "UAT-CHAIN");
  if (g) return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "带队子", message: `UAT-LEAD:${g} 再派一个下级` }) ?? { content: "父：委派了带队子。" };
  g = tag(input, "UAT-REVIEW");
  if (g) return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "reviewer", agent_name: "审查子", message: `UAT-REVIEWER:${g} 看 b.py` }) ?? { content: "父：委派了审查子。" };
  g = tag(input, "UAT-FAIL");
  if (g) return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "reviewer", agent_name: "失败子", message: `UAT-FAILER:${g} 会失败` }) ?? { content: "父：委派了失败子。" };
  g = tag(input, "UAT-APPROVE");
  if (g) return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "提权子", message: `UAT-ESCALATE:${g} 提权跑命令` }) ?? { content: "父：委派了提权子。" };
  if (input.includes("UAT-WAIT")) return callTool(tools, toolResults, "wait_messages", {}) ?? { content: "父：等完了。" };
  if (input.includes("UAT-READ")) return callTool(tools, toolResults, "session_read", { session_id: childIdIn(raw) }) ?? { content: "父：读了进展。" };
  if (input.includes("UAT-SEND")) return callTool(tools, toolResults, "session_send", { session_id: childIdIn(raw), message: "UAT-FOLLOW 顺便看看 c.py" }) ?? { content: "父：发了补充。" };
  if (input.includes("<agent_message")) return { content: "父：收到汇报。" };
  return { content: "好的。" };
};

const backend = new RealConversationBackend();

test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  await backend.start(script, {
    logLevel: "info",
    childAgents: [
      { agent_id: "lead", role: "带队", description: "再派一个下级", system_prompt: "你可以委派下级。", allowed_tools: ["delegate_task", "wait_messages"] },
      { agent_id: "runner", role: "跑命令", description: "跑后台命令", system_prompt: "跑命令。", allowed_tools: ["execute_terminal"] },
      { agent_id: "reviewer", role: "审查", description: "只读审查", system_prompt: "只读。", allowed_tools: ["read_file"] },
    ],
  });
});

test.afterAll(async () => {
  for (const item of holds.values()) item.open();
  writeFileSync(path.join(SHOTS, `notes-${test.info().workerIndex}.json`), JSON.stringify(notes, null, 2));
  await backend.stop();
});

test.beforeEach(async ({ page }) => {
  test.skip(!backend.hasTerminalWorker, "需要本仓构建的 terminal-worker（cargo build）");
  await page.setViewportSize({ width: 1600, height: 960 });
  await backend.route(page);
});

// ── 小工具 ──

async function shot(page: Page, id: string, title: string, expected: string, observed: string): Promise<void> {
  await page.screenshot({ path: path.join(SHOTS, `${id}.png`), animations: "disabled" });
  notes.push({ id, title, expected, observed });
}

async function settledWith(sessionId: number, count: number): Promise<void> {
  await expect.poll(async () => {
    const runs = await backend.runs(sessionId);
    return runs.length >= count && !["running", "suspended"].includes(runs.at(-1)!.status);
  }, { timeout: 30_000 }).toBe(true);
}

async function statusOf(sessionId: number): Promise<string | undefined> {
  return (await backend.runs(sessionId)).at(-1)?.status;
}

const touch = (file: string) => writeFileSync(path.join(backend.workspaceRoot, file), "");

async function derivedOf(parent: number): Promise<number> {
  const body = await (await backend.api.get(`/sessions/${parent}/observation`)).json() as { messages: unknown[] };
  const found = JSON.stringify(body.messages).match(/child_session_id\\?":(\d+)/);
  return found ? Number(found[1]) : 0;
}

async function child(parent: number): Promise<number> {
  let id = 0;
  await expect.poll(async () => (id = await derivedOf(parent)), { timeout: 30_000 }).toBeGreaterThan(0);
  return id;
}

/** 新会话，打开它的页面。 */
async function openSession(page: Page): Promise<number> {
  const id = await backend.unstartedSession();
  await page.goto(`/sessions/${id}`);
  await expect(page.getByLabel("消息输入")).toBeVisible();
  return id;
}

/** 会话侧栏的「后台任务」卡；右侧面板展开时侧栏是收着的浮层，先点开。 */
async function card(page: Page): Promise<Locator> {
  const region = page.getByRole("region", { name: "后台任务" });
  // 有后台工作才有侧栏（页头入口随之出现）：先等入口出现，再看要不要点开。
  await expect(page.getByRole("button", { name: /^会话侧栏/ }).first()).toBeVisible({ timeout: 30_000 });
  if (!await region.isVisible()) await page.getByRole("button", { name: /^会话侧栏/ }).first().click();
  await expect(region).toBeVisible();
  return region;
}

const dock = (page: Page) => page.getByRole("complementary", { name: "右侧面板" });
const boardList = (page: Page) => dock(page).locator('[data-slot="background-tasks-board"]');
const childHeader = (page: Page) => dock(page).locator('[data-slot="board-child-header"]');

/** 展开收起的过程与工具组，截图与点击看得到调用行。 */
async function expandAll(page: Page): Promise<void> {
  const collapsed = page.getByRole("button", { name: /展开过程/ });
  for (let guard = 0; guard < 10 && await collapsed.count(); guard++) await collapsed.first().click();
  const groups = page.locator('[data-slot="activity-head"][aria-expanded="false"]');
  for (let guard = 0; guard < 20 && await groups.count(); guard++) await groups.first().click();
}

/** 父会话在 wait_messages 上等：带队子已答完（中间汇报），孙会话的后台命令还在跑。返回 [父, 子, 孙]。 */
async function waitingChain(page: Page, g: string): Promise<[number, number, number]> {
  const parent = await openSession(page);
  await backend.say(parent, `UAT-CHAIN:${g}`);
  await settledWith(parent, 1);
  const lead = await child(parent);
  const grand = await child(lead);
  await settledWith(grand, 1);
  await settledWith(lead, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  await backend.say(parent, "UAT-WAIT");
  await expect.poll(() => statusOf(parent), { timeout: 30_000 }).toBe("suspended");
  return [parent, lead, grand];
}

// ── A. 侧栏卡 ──

test("A1/C2/B1 自己的后台命令：卡上一行带计时与停止、角标 1；时间线点它进看板定位并展开", async ({ page }) => {
  const g = "a1";
  const session = await openSession(page);
  await backend.say(session, `UAT-OWN:${g}`);
  const box = await card(page);
  const row = box.locator('[data-kind="command"]');
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await expect(row.getByRole("button", { name: "停止" })).toBeVisible();
  await expect(page.getByRole("button", { name: /1 个后台任务运行中/ }).first()).toBeVisible();
  await page.waitForTimeout(1200);
  await shot(page, "A1-01-card-own-command", "A1 卡上自己的后台命令", "运行中一行：终端图标、名字、计时、停止；页头角标「1 个后台任务运行中」", "一行，带计时与停止；角标 1");

  await expandAll(page);
  await page.locator("main").getByRole("button", { name: /^在后台任务中查看：/ }).first().click();
  const tabRow = boardList(page).locator('[data-kind="command"]');
  await expect(tabRow.locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true");
  await expect(boardList(page)).toContainText(waitFor(g).slice(0, 12));
  await shot(page, "C2-01-timeline-command-reveals", "C2 时间线的后台命令行进看板", "右侧面板「后台任务」打开，这一条定位并展开，看得到命令与输出", "已定位并展开，详情显示命令");
  await shot(page, "B1-01-tab-sections", "B1 标签的两段结构", "「运行中 N」「已结束 N」两段，可折叠；命令可就地展开", "运行中 1，命令已展开");
  touch(g);
  await expect(tabRow).toHaveAttribute("data-status", "completed", { timeout: 30_000 });
  await shot(page, "B1-02-tab-ended", "B1 命令结束后", "落到「已结束」，显示总耗时", "已结束 1");
});

test("A2/A5 子 Agent 在跑、它的命令也在跑：卡上 2 行、角标 2；点子 Agent 行进子会话详情", async ({ page }) => {
  const g = "a2";
  const parent = await openSession(page);
  await backend.say(parent, `UAT-CHILD-HOLD:${g}`);
  const runner = await child(parent);
  const box = await card(page);
  await expect(box.locator('[data-kind="command"]')).toHaveCount(1, { timeout: 30_000 });
  await expect(box.locator(`[data-kind="session"][data-session-id="${runner}"]`)).toBeVisible();
  await expect(box.locator('[data-kind="command"]')).toContainText("跑命令子");
  await expect(page.getByRole("button", { name: /2 个后台任务运行中/ }).first()).toBeVisible();
  await shot(page, "A2-01-card-child-and-its-command", "A2 子 Agent 与它的命令", "两行：子 Agent（可停）与它的命令（名字后带「跑命令子」，可停）；角标 2", "两行，命令带所属会话名；角标 2");

  await box.locator(`[data-kind="session"][data-session-id="${runner}"]`).getByRole("button", { name: "跑命令子" }).click();
  await expect(childHeader(page)).toContainText("跑命令子");
  await expect(childHeader(page).getByRole("button", { name: "停止子 Agent" })).toBeVisible();
  await shot(page, "A5-01-card-child-opens-view", "A5 点卡上的子 Agent 行", "看板进它的子会话详情：返回行「‹ 名字」，右端停止", "进入子会话详情");
  await shot(page, "B3-01-child-view-header", "B3 子会话详情", "头部只有返回、名字与停止，正文第一条是来自上级的任务说明", "头部：返回、跑命令子、停止");
  touch(g);
  hold(g).open();
  await settledWith(runner, 1);
});

test("A3/B2/D3 已答完、底下还在跑：卡上只列孙会话的命令；看板嵌套子项；单停后整条链交最终汇报", async ({ page }) => {
  const [parent, lead, grand] = await waitingChain(page, "a3");
  const box = await card(page);
  const leaf = box.locator(`[data-kind="command"][data-session-id="${grand}"]`);
  await expect(leaf).toBeVisible({ timeout: 30_000 });
  await expect(leaf).toContainText("跑命令孙");
  await expect(box.locator(`[data-kind="session"][data-session-id="${lead}"]`)).toHaveCount(0);
  await shot(page, "A3-01-card-leaf-of-grandchild", "A3 卡上平铺叶子", "带队子已答完不占行；孙会话的命令一行，带「跑命令孙」，可停", "只有孙会话的命令一行");

  await leaf.getByRole("button", { name: "等 a3" }).click();
  const leadRow = boardList(page).locator(`[data-kind="session"][data-session-id="${lead}"]`).first();
  await expect(leadRow).toHaveAttribute("data-status", "running");
  await expect(leadRow.locator('[data-slot="board-subtasks"]')).toContainText("项运行中");
  await expect(leadRow.locator(":scope > div").first().getByRole("button", { name: "停止子 Agent" })).toHaveCount(0);
  await shot(page, "B2-01-tab-nested-subtasks", "B2 看板嵌套子项", "带队子留在运行中、行上无停止；下面「N 项运行中」：孙会话与它的命令，可停", "嵌套组显示孙会话与命令");

  const cancelled = page.waitForResponse((r) => r.url().includes(`/sessions/${grand}/tool-calls/`) && r.url().endsWith("/cancel"));
  // 右侧面板展开时侧栏改成浮层、收着：重新点开再停。
  await (await card(page)).locator(`[data-kind="command"][data-session-id="${grand}"]`).getByRole("button", { name: "停止" }).click();
  expect((await cancelled).ok()).toBe(true);
  await settledWith(grand, 2);
  await settledWith(lead, 2);
  await settledWith(parent, 2);
  await expect(leadRow).toHaveAttribute("data-status", "completed", { timeout: 30_000 });
  await expect(boardList(page).locator(`[data-kind="command"][data-session-id="${grand}"]`)).toHaveCount(0);
  await shot(page, "D3-01-single-stop-chain-reports", "D3 单停孙会话的命令", "孙会话开 Run 交最终汇报 → 带队子交最终汇报 → 父会话被叫醒；看板落到已结束", `孙 ${(await backend.runs(grand)).length} 个 Run、子 ${(await backend.runs(lead)).length} 个 Run、父 ${(await backend.runs(parent)).length} 个 Run，均已落定`);
  await expandAll(page);
  await shot(page, "D3-02-parent-final", "D3 父会话收到最终汇报", "父会话第二个 Run 读到最终汇报并收尾", "父会话已收尾");
});

test("A4 全部结束、其中一个失败：卡上「N 已结束 · 1 失败」，点它进看板列表", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-FAIL:a4");
  const failer = await child(parent);
  await settledWith(failer, 1);
  await settledWith(parent, 2);
  const box = await card(page);
  await expect(box.getByRole("button", { name: /已结束/ })).toContainText("1 失败", { timeout: 30_000 });
  await shot(page, "A4-01-card-ended-failed", "A4 已结束与失败", "运行中为空，一行「1 已结束 · 1 失败」", "显示「1 已结束 · 1 失败」");
  await box.getByRole("button", { name: /已结束/ }).click();
  await expect(boardList(page)).toContainText("已结束 1");
  await expect(boardList(page).locator(`[data-session-id="${failer}"]`)).toContainText("失败");
  await shot(page, "A5-02-ended-opens-list", "A5 点「已结束」", "看板打开列表，已结束一段里是失败的子 Agent", "列表打开，子 Agent 标「失败」");
});

// ── B. 看板 ──

test("B4 子会话详情里打开孙会话：替换为孙会话详情，返回回到列表", async ({ page }) => {
  const [, lead, grand] = await waitingChain(page, "b4");
  await expandAll(page);
  await page.locator("main").getByRole("button", { name: /在后台任务中查看/ }).first().click();
  await expect(childHeader(page)).toContainText("带队子");
  await expandAll(page);
  // 「打开」悬停才显示（不是没有）：直接按名字点。
  await dock(page).getByRole("button", { name: "打开子 Agent：跑命令孙" }).first().click({ force: true });
  await expect(childHeader(page)).toContainText("跑命令孙");
  await shot(page, "B4-01-open-grandchild", "B4 打开孙会话", "子会话详情替换为孙会话", "头部变为「跑命令孙」");
  await childHeader(page).getByRole("button", { name: "返回后台任务" }).click();
  await expect(boardList(page)).toBeVisible();
  await shot(page, "B4-02-back-to-list", "B4 返回", "回到列表", "回到列表");
  touch("b4");
  await settledWith(grand, 1);
  void lead;
});

test("B5 右侧面板铺满与还原", async ({ page }) => {
  const session = await openSession(page);
  await backend.say(session, "UAT-OWN:b5");
  await (await card(page)).getByRole("button", { name: "等 b5" }).click();
  await dock(page).getByRole("button", { name: "铺满右侧面板" }).click();
  await expect(page.locator("main")).toBeHidden();
  await shot(page, "B5-01-maximized", "B5 铺满", "右侧面板占满对话区", "主区隐藏、右侧面板铺满");
  await dock(page).getByRole("button", { name: "显示会话" }).click();
  await expect(page.locator("main")).toBeVisible();
  await shot(page, "B5-02-restored", "B5 还原", "恢复原宽度，对话区可见", "已还原");
  touch("b5");
});

test("B6/B7 换会话显示那个会话的标签组、切回原样；去配置页面板隐藏，回来原样", async ({ page }) => {
  const first = await openSession(page);
  await backend.say(first, "UAT-REVIEW:b6");
  const reviewer = await child(first);
  await (await card(page)).locator(`[data-session-id="${reviewer}"]`).getByRole("button", { name: "审查子" }).click();
  await expect(childHeader(page)).toContainText("审查子");
  await shot(page, "B6-01-first-child-view", "B6 第一个会话的子会话详情", "看着审查子", "子会话详情");

  // 应用内换会话（整页重载会清掉面板状态）：「新会话」转到工作区未开始的那个会话。
  const second = await backend.unstartedSession();
  await page.getByRole("button", { name: "新会话", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${second}$`));
  await expect(dock(page).locator('[data-slot="dock-content-picker"]')).toBeVisible();
  await backend.say(second, "UAT-OWN:b6x");
  await (await card(page)).getByRole("button", { name: "等 b6x" }).click();
  await expect(boardList(page).locator('[data-kind="command"]')).toHaveCount(1, { timeout: 30_000 });
  await shot(page, "B6-02-second-board", "B6 换到第二个会话", "面板显示第二个会话自己的标签组；看板是它的", "列表只有第二个会话的命令");

  // 浏览器后退是应用内导航：切回第一个会话，看板仍停在审查子的详情。
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`/sessions/${first}$`));
  await expect(childHeader(page)).toContainText("审查子");
  await shot(page, "B6-03-back-to-first", "B6 切回第一个会话", "标签组与子会话详情都恢复", "仍在审查子的详情");

  await page.getByRole("button", { name: /系统配置/ }).first().click();
  await expect(page).toHaveURL(/configuration/);
  await expect(dock(page)).toBeHidden();
  await shot(page, "B7-01-configuration-hides-dock", "B7 配置页", "右侧面板隐藏", "面板隐藏");
  await page.goBack();
  await expect(childHeader(page)).toContainText("审查子");
  touch("b6x");
  hold("b6").open();
  await settledWith(reviewer, 1);
});

// ── C. 打开子 Agent 的入口 ──

test("C1/C3/C4 时间线委派行、Agent 来信「打开来源会话」、session_read 卡片：都进子会话详情", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-REVIEW:c1");
  const reviewer = await child(parent);
  await settledWith(parent, 1);
  await expandAll(page);
  await page.locator("main [data-tool-call-id]").filter({ hasText: "审查子" }).first().getByRole("button", { name: /在后台任务中查看/ }).click();
  await expect(childHeader(page)).toContainText("审查子");
  await shot(page, "C1-01-timeline-delegation", "C1 时间线委派行", "直接进审查子的子会话详情", "进入子会话详情");
  await childHeader(page).getByRole("button", { name: "返回后台任务" }).click();

  await backend.say(parent, "UAT-READ");
  await settledWith(parent, 2);
  await expandAll(page);
  // session_read 的调用行：「打开」悬停才显示，按名字点。
  await page.locator("main").getByRole("button", { name: /^打开会话：/ }).last().click({ force: true });
  await expect(childHeader(page)).toContainText("审查子");
  await shot(page, "C4-01-session-read-open", "C4 session_read 卡片的打开", "进子会话详情", "进入子会话详情");
  await childHeader(page).getByRole("button", { name: "返回后台任务" }).click();

  hold("c1").open();
  await settledWith(reviewer, 1);
  await settledWith(parent, 3);
  await expandAll(page);
  const toggle = page.locator('main [data-slot="agent-message-toggle"]').last();
  await toggle.click();
  await page.locator("main").getByRole("button", { name: "打开来源会话" }).last().click();
  await expect(childHeader(page)).toContainText("审查子");
  await shot(page, "C3-01-agent-message-open-source", "C3 Agent 来信打开来源会话", "进子会话详情", "进入子会话详情");
});

test("C5 子 Agent 的终端审批卡：来源名进子会话详情", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-APPROVE:c5");
  const escalator = await child(parent);
  const origin = page.getByRole("button", { name: /打开来源会话：提权子/ });
  await expect(origin).toBeVisible({ timeout: 30_000 });
  await shot(page, "C5-01-approval-card", "C5 终端审批卡", "页面底部出现提权子的终端审批，页头带来源名", "审批卡出现");
  await origin.click();
  await expect(childHeader(page)).toContainText("提权子");
  await shot(page, "C5-02-approval-open-source", "C5 来源名进子会话详情", "进提权子的子会话详情", "进入子会话详情");
  await page.getByRole("button", { name: /拒绝/ }).first().click();
  await settledWith(escalator, 1);
});

// ── D. 停止语义 ──

test("D1 子 Agent 在跑：头部「停止子 Agent」，父会话收到停止通知", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-REVIEW:d1");
  const reviewer = await child(parent);
  await settledWith(parent, 1);
  await (await card(page)).locator(`[data-session-id="${reviewer}"]`).getByRole("button", { name: "审查子" }).click();
  const cancelled = page.waitForResponse((r) => r.url().endsWith(`/sessions/${reviewer}/cancel`));
  await childHeader(page).getByRole("button", { name: "停止子 Agent" }).click();
  expect((await cancelled).status()).toBe(202);
  hold("d1").open();
  await settledWith(reviewer, 1);
  expect((await backend.runs(reviewer)).at(-1)!.status).toBe("cancelled");
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toContain("notice");
  await shot(page, "D1-01-stop-running-child", "D1 停止在跑的子 Agent", "子 Agent 落到已停止；父会话队列里留下停止通知（父空闲不开 Run）", `子 Run=${(await backend.runs(reviewer)).at(-1)!.status}，父队列 ${JSON.stringify(backend.queue(parent).map((m) => m.kind))}`);
});

test("D2 空闲、底下还在跑的子会话被停：在等的父会话被叫醒", async ({ page }) => {
  const [parent, lead] = await waitingChain(page, "d2");
  expect((await backend.api.post(`/sessions/${lead}/cancel`)).status()).toBe(202);
  await settledWith(parent, 2);
  const seen = backend.requestsWith("UAT-WAIT").at(-1)!.messages.map(messageText).join("\n");
  expect(seen).toContain("The user stopped session");
  await expandAll(page);
  await shot(page, "D2-01-idle-stop-wakes-parent", "D2 停掉空闲的子会话", "父会话从 suspended 被叫醒，读到「The user stopped session」", "父会话第二个 Run 已收尾，读到停止通知");
});

test("D4 侧栏会话自己单停一条命令：不开新 Run，回执留在队列", async ({ page }) => {
  const session = await openSession(page);
  await backend.say(session, "UAT-OWN:d4");
  await settledWith(session, 1);
  const box = await card(page);
  const row = box.locator('[data-kind="command"]');
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  await row.getByRole("button", { name: "停止" }).click();
  await expect.poll(() => backend.queue(session).map((m) => m.kind), { timeout: 30_000 }).toEqual(["background_result"]);
  await page.waitForTimeout(1500);
  expect(await backend.runs(session)).toHaveLength(1);
  await shot(page, "D4-01-sidebar-single-stop", "D4 侧栏会话单停", "不开新 Run；回执扣在队列里；卡片落到已结束", `Run 数 ${(await backend.runs(session)).length}，队列 ${JSON.stringify(backend.queue(session).map((m) => m.kind))}`);
});

test("D5 「全部停止」：自己的命令与子项里的命令各停一次", async ({ page }) => {
  const [parent, lead, grand] = await waitingChain(page, "d5");
  await backend.api.post(`/sessions/${parent}/cancel`);
  await settledWith(parent, 1);
  await backend.say(parent, "UAT-OWN:d5own");
  const box = await card(page);
  await expect(box.locator('[data-kind="command"]')).toHaveCount(2, { timeout: 30_000 });
  await shot(page, "D5-01-before-stop-all", "D5 全部停止之前", "两行：父自己的命令与孙会话的命令", "两行");
  await box.getByRole("button", { name: "全部停止" }).click();
  await expect(box.locator('[data-kind="command"]')).toHaveCount(0, { timeout: 30_000 });
  await settledWith(grand, 2);
  await shot(page, "D5-02-after-stop-all", "D5 全部停止之后", "两条都停下；孙会话收尾交汇报", `孙 ${(await backend.runs(grand)).length} 个 Run，子 ${(await backend.runs(lead)).length} 个 Run`);
});

test("D6 停掉已经什么都不剩的子 Agent：父会话不被叫醒", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-REVIEW:d6");
  const reviewer = await child(parent);
  hold("d6").open();
  await settledWith(reviewer, 1);
  await settledWith(parent, 2);
  const before = (await backend.runs(parent)).length;
  expect((await backend.api.post(`/sessions/${reviewer}/cancel`)).status()).toBe(202);
  await page.waitForTimeout(1500);
  expect(backend.queue(parent)).toEqual([]);
  expect((await backend.runs(parent)).length).toBe(before);
  await shot(page, "D6-01-stop-settled-child", "D6 停掉已了结的子 Agent", "父会话队列为空、不开 Run", `父 Run 数保持 ${before}，队列为空`);
});

test("D7 委派子会话不能单独删；删父会话一并删掉", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-REVIEW:d7");
  const reviewer = await child(parent);
  const refused = await backend.api.delete(`/sessions/${reviewer}`);
  expect(refused.status()).toBe(409);
  const code = (await refused.json()).detail.code;
  expect(code).toBe("SESSION_NOT_DELETABLE");
  hold("d7").open();
  await settledWith(reviewer, 1);
  expect((await backend.api.delete(`/sessions/${parent}`)).ok()).toBe(true);
  expect((await backend.api.get(`/sessions/${reviewer}`)).status()).toBe(404);
  await shot(page, "D7-01-delete-rules", "D7 删除规则", "单删子会话 409 SESSION_NOT_DELETABLE；删父会话后子会话 404", `单删返回 409 ${code}；删父后子会话 404`);
});

test("D8 停止主对话：子 Agent 照常运行", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-CHILD-HOLD:d8");
  const runner = await child(parent);
  await expect.poll(() => statusOf(runner), { timeout: 30_000 }).toBe("running");
  await backend.api.post(`/sessions/${parent}/cancel`);
  await settledWith(parent, 1);
  await page.waitForTimeout(1000);
  expect(await statusOf(runner)).toBe("running");
  const box = await card(page);
  await expect(box.locator(`[data-session-id="${runner}"][data-kind="session"]`)).toBeVisible();
  await shot(page, "D8-01-stop-main-keeps-child", "D8 停止主对话", "子 Agent 与它的命令照常在跑，卡上仍是运行中", `子 Run=${await statusOf(runner)}`);
  touch("d8");
  hold("d8").open();
  await settledWith(runner, 1);
});

// ── E. 边界 ──

test("E1 收尾中：不计时、不能停", async ({ page }) => {
  const session = await openSession(page);
  await backend.say(session, "UAT-OWN-HOLD:e1");
  const box = await card(page);
  const row = box.locator('[data-kind="command"]');
  await expect(row).toHaveCount(1, { timeout: 30_000 });
  touch("e1");
  await expect(row).toHaveAttribute("data-status", "settling", { timeout: 30_000 });
  await expect(row.getByRole("button", { name: "停止" })).toHaveCount(0);
  await shot(page, "E1-01-settling", "E1 收尾中", "命令已结束、结论等活动 Run 并入：显示「收尾中」，不计时、无停止", "显示收尾中，无停止");
  hold("e1").open();
  await settledWith(session, 1);
});

test("E4/E5 刷新后看板恢复；派生方被删后看板的子会话视图随之释放", async ({ page }) => {
  const parent = await openSession(page);
  await backend.say(parent, "UAT-REVIEW:e4");
  const reviewer = await child(parent);
  await (await card(page)).locator(`[data-session-id="${reviewer}"]`).getByRole("button", { name: "审查子" }).click();
  await expect(childHeader(page)).toContainText("审查子");
  await page.reload();
  await expect(page.getByLabel("消息输入")).toBeVisible();
  await expect((await card(page)).locator(`[data-session-id="${reviewer}"]`)).toBeVisible();
  await shot(page, "E5-01-reload", "E5 刷新", "刷新后侧栏卡恢复，子 Agent 仍在运行中", "恢复一致");

  await (await card(page)).locator(`[data-session-id="${reviewer}"]`).getByRole("button", { name: "审查子" }).click();
  await expect(childHeader(page)).toContainText("审查子");
  hold("e4").open();
  await settledWith(reviewer, 1);
  await backend.api.delete(`/sessions/${parent}`);
  // 委派子会话只随派生方删除：删除帧点名二者，停靠区与看板视图随之释放，不再停在已删的子会话上。
  await expect(childHeader(page)).toHaveCount(0, { timeout: 30_000 });
  await shot(page, "E4-01-child-released", "E4 派生方被删", "看板的子会话视图随删除释放", "子会话视图消失");
});

