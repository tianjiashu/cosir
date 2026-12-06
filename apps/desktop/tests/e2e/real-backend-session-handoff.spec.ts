import { expect, test, type Page } from "@playwright/test";

import { callTool, messageText, RealConversationBackend, type ModelScript, type ModelTurn } from "./real-conversation-backend";

/**
 * 真实集成：Agent 把工作交出去的两条路，从页面一路走到真实后端（生产入口、actor、ReAct、SQLite）与脚本模型。
 * - `start_session`：Agent 只出提议卡，用户点「开始」才开出侧栏会话；它跑完把结论汇报回提议方；撤回提议所在的
 *   回合不收回它，但它跑完不再汇报，只留一条不唤醒的通知随提议方下次开口带上；重复点击是同一个。
 * - `delegate_task(context="fork")`：带着当前对话的只读子会话，看板里只看到它自己的部分，结论回到发起方。
 * 每一步截图存进测试输出目录，供人工检查渲染。
 */

const SIDE_TASK = "SIDE-TASK";
const SIDE_BACKGROUND =
  "主线正在重构 b.py 的调用方，目标是把 side() 的返回值改成真正的布尔判断。已排除 a.py：它只转发参数、不参与判断。侧线只查 b.py 和它的调用点，不改主线正在动的文件，查完把结论和证据位置交回来。";
const DELEGATE_TASK = "DELEGATE-TASK";

/** 开出的会话在模型里等它放行；默认放行，需要它停住的用例换一个新的。 */
let sideGate = gate(true);
function gate(open = false): { promise: Promise<void>; open: () => void } {
  let release = () => {};
  const promise = open ? Promise.resolve() : new Promise<void>((resolve) => { release = resolve; });
  return { promise, open: () => release() };
}

/** 一段脚本：按本回合的输入分派；同一条输入之内按已有的工具结果数推进。 */
const script: ModelScript = ({ input, toolResults, tools }) => {
  // 先认派给下游的任务说明与汇报：开出的会话、带上下文的子会话的历史里也有发起方的原话。
  if (input.includes(SIDE_TASK)) return { content: "侧线查清了：`b.py` 的 `side()` 恒返回 1，调用方把它当成了布尔值。", hold: sideGate.promise };
  if (input.includes(DELEGATE_TASK)) return { content: "核对完毕：`b.py` 只有一个函数，前面的判断成立。" };
  if (input.includes("<agent_message")) return { content: "收到汇报，侧线结论已经回来了。" };
  const propose = (context: "fork" | "fresh", initiation: "own_initiative" | "user_asked" = "own_initiative"): ModelTurn =>
    callTool(tools, toolResults, "start_session", {
      title: initiation === "user_asked" ? "按要求的侧线" : context === "fork" ? "侧线排查" : "全新侧线",
      message: `${SIDE_TASK} 查清 b.py 里 side() 的问题，结论写清楚调用方哪里用错了。`,
      context,
      initiation,
      // 全新会话没有继承的对话，背景必填（至少 80 字）；带上下文的省略。
      ...(context === "fresh" ? { background: SIDE_BACKGROUND } : {}),
    }) ?? { content: initiation === "user_asked" ? "已经按你说的另开了一个会话去查侧线。" : "我提议另开一个会话专门排查侧线，点卡片上的「开始」即可。" };
  // 第一步顺带说一句：带上下文开出的会话应当继承到这句话。
  if (input.includes("提议带上下文")) return { ...propose("fork"), ...(toolResults === 0 ? { content: "主线我继续做；侧线问题在 `b.py`。" } : {}) };
  if (input.includes("提议全新")) return propose("fresh");
  if (input.includes("另开一个会话去查")) return propose("fresh", "user_asked");
  if (input.includes("带上下文委派"))
    return callTool(tools, toolResults, "delegate_task", { context: "fork", agent_name: "核对助手", message: `${DELEGATE_TASK} 核对前面关于 b.py 的判断。` })
      ?? { content: "已经交给一个带着当前对话的子会话去核对。" };
  return { content: "好的。" };
};

const backend = new RealConversationBackend();

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.beforeAll(async () => {
  await backend.start(script);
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

async function openNewSession(page: Page): Promise<number> {
  const sessionId = await backend.unstartedSession();
  await page.goto(`/sessions/${sessionId}`);
  await expect(page.getByLabel("消息输入")).toBeVisible();
  return sessionId;
}

/** 脚本模型最近一次发出的 `start_session` 调用 id（卡片不再暴露调用 id，直连接口重按时用）。 */
function lastStartSessionCallId(): string {
  const calls = backend.modelRequests.flatMap((request) => request.messages)
    .flatMap((message) => (message.tool_calls ?? []) as { id: string; function: { name: string } }[]);
  return calls.filter((call) => call.function.name === "start_session").at(-1)!.id;
}

const sidebar = (page: Page) => page.getByRole("navigation", { name: "工作区会话列表" });
const proposalCard = (page: Page) => page.locator('[data-slot="session-proposals-card"]').last();
const proposalRow = (page: Page, title: string) => page.locator('[data-slot="session-proposal-row"]').filter({ hasText: title }).last();

test("带上下文的提议：点「开始」开出侧栏分叉，跑完汇报回提议方；重复点击是同一个", async ({ page }) => {
  const proposer = await openNewSession(page);
  await send(page, "主线先做着，提议带上下文的侧线会话");
  await expect(page.getByText("我提议另开一个会话专门排查侧线")).toBeVisible({ timeout: 30_000 });
  // 回合正常完成、过程默认收起后，另开会话卡仍挂在回复下方（不再随过程折叠）。
  const card = proposalCard(page);
  await expect(card).toBeVisible();
  await expect(card).toContainText("侧线排查");
  await expect(card).toContainText("带着当前对话");
  await expect(card).toContainText("查清 b.py 里 side() 的问题");
  // 提议本身不建会话。
  expect((await backend.sessions()).map((s) => s.session_id)).toEqual([proposer]);
  await shot(page, "01-proposal-card");

  const toolCallId = lastStartSessionCallId();
  await card.getByRole("button", { name: "开始新会话：侧线排查" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/sessions/${proposer}$`), { timeout: 15_000 });
  const started = Number(new URL(page.url()).pathname.split("/").pop());
  // 再按一次（界面上按钮在请求中已禁用，这里直接走同一个接口）：后端幂等，返回同一个会话。
  const again = await backend.api.post(`/sessions/${proposer}/tool-calls/${toolCallId}/start-session`);
  expect((await again.json()).session_id).toBe(started);
  await expect(page.locator('[data-slot="session-origin"]')).toContainText("开出");
  // 带上下文开出的是一次分叉：复制来的历史在切点分隔行之上，默认收起。
  await expect(page.locator('[data-slot="fork-boundary"]')).toContainText("复制自");
  // 任务说明是用户气泡，上方一行说明由谁开出。
  await expect(page.locator('[data-slot="input-origin"]')).toContainText("开出");
  await expect(page.locator('[data-role="user"]').first()).toContainText("查清 b.py 里 side() 的问题");
  await expect(page.getByText("侧线查清了", { exact: false })).toBeVisible({ timeout: 30_000 });
  await expect(sidebar(page).getByText("侧线排查")).toBeVisible();
  await shot(page, "02-started-fork-session");

  const sessions = await backend.sessions();
  expect(sessions.filter((s) => s.session_id !== proposer).map((s) => s.session_id)).toEqual([started]);
  expect(sessions.find((s) => s.session_id === started)?.session_type).toBe("user_fork");

  // 回到提议方：卡片变「打开」，汇报开出提议方的新回合。
  await sidebar(page).getByText(/主线先做着|侧线问题排查/).first().click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${proposer}$`));
  await expect(proposalCard(page).getByRole("button", { name: "打开新会话：侧线排查" })).toBeVisible();
  await expect(page.getByText("收到汇报，侧线结论已经回来了。")).toBeVisible({ timeout: 30_000 });
  await shot(page, "03-proposer-after-report");
});

test("全新提议：开出顶层会话；它还在跑时撤回提议所在的回合，它照常跑完，提议方不被唤醒、下次开口时收到通知", async ({ page }) => {
  const proposer = await openNewSession(page);
  await send(page, "提议全新的侧线会话");
  await expect(page.getByText("我提议另开一个会话专门排查侧线")).toBeVisible({ timeout: 30_000 });
  const card = proposalCard(page);
  await expect(card).toContainText("全新会话");
  await card.getByRole("button", { name: /查清 b.py/ }).click();
  await expect(card).toContainText("已排除 a.py");
  await shot(page, "04a-fresh-proposal-with-background");
  sideGate = gate();
  await card.getByRole("button", { name: "开始新会话：全新侧线" }).click();
  await expect(page).not.toHaveURL(new RegExp(`/sessions/${proposer}$`), { timeout: 15_000 });
  const started = Number(new URL(page.url()).pathname.split("/").pop());
  // 全新会话没有继承的历史：头部只说由谁开出；任务说明是用户气泡（背景在前、任务在后）。
  await expect(page.locator('[data-slot="session-origin"]')).toContainText("开出");
  await expect(page.locator('[data-slot="session-origin"]')).not.toContainText("截至");
  await expect(page.locator('[data-slot="input-origin"]')).toContainText("开出");
  await expect(page.locator('[data-role="user"]').first()).toContainText("查清 b.py 里 side() 的问题");
  await shot(page, "04-started-fresh-session-running");

  // 开出的会话还停在模型里：回到提议方撤回提议所在的回合（这时它还是最后一个回合）。
  await page.goto(`/sessions/${proposer}`);
  await page.getByText("提议全新的侧线会话").hover();
  await page.getByRole("button", { name: "撤回" }).first().click();
  await expect(page.getByText("我提议另开一个会话专门排查侧线")).toHaveCount(0);
  await shot(page, "05-proposer-after-withdraw");
  sideGate.open();

  // 开出的会话不被收回：照常跑完、留在侧栏。
  await expect(sidebar(page).getByText("全新侧线")).toBeVisible();
  const runsBefore = (await backend.runs(proposer)).length;
  // 提议方那一回合已撤回：不交汇报（不开提议方的新 Run），只排一条不唤醒的通知。
  await expect.poll(
    () => backend.queue(proposer).some((m) => m.payload.notice_kind === "withdrawn_proposal_settled"),
    { timeout: 30_000 },
  ).toBe(true);
  expect((await backend.runs(proposer)).length).toBe(runsBefore);
  await expect(page.getByText("收到汇报，侧线结论已经回来了。")).toHaveCount(0);
  await shot(page, "06-proposer-quiet-after-withdraw");

  // 用户再开口时通知随这次输入并入：提议方知道那个会话已做完，但读到的不是汇报。
  await send(page, "继续主线");
  await expect(page.getByText("好的。")).toBeVisible({ timeout: 30_000 });
  const [resumed] = backend.requestsWith("继续主线").slice(-1);
  const seen = resumed.messages.map(messageText).join("\n");
  expect(seen).toContain("which you proposed in a turn the user withdrew, has finished");
  // 汇报会带上开出会话的最终回复；通知只交代来由与去处、不带正文。
  expect(seen).not.toContain("侧线查清了");
  const after = await backend.sessions();
  expect(after.find((s) => s.session_id === started)?.session_type).toBe("user");
});

test("用户要求另开会话：调用里当场开出，卡片一出现就是「打开」并标明按你的要求，跑完汇报回来", async ({ page }) => {
  const asker = await openNewSession(page);
  await send(page, "主线我自己来，另开一个会话去查侧线");
  await expect(page.getByText("已经按你说的另开了一个会话去查侧线。")).toBeVisible({ timeout: 30_000 });
  // 没有「开始」这一步：回复出来时会话已经在侧栏里。
  await expect(sidebar(page).getByText("按要求的侧线")).toBeVisible();
  const card = proposalRow(page, "按要求的侧线");
  await expect(card).toContainText("按你的要求开出");
  await expect(card.getByRole("button", { name: "开始新会话：按要求的侧线" })).toHaveCount(0);
  await expect(card.getByRole("button", { name: "打开新会话：按要求的侧线" })).toBeVisible();
  await shot(page, "07a-user-asked-session-card");
  await expect(page.getByText("收到汇报，侧线结论已经回来了。")).toBeVisible({ timeout: 30_000 });
  const started = (await backend.sessions()).find((s) => s.title === "按要求的侧线");
  expect(started?.session_type).toBe("user");
  expect(asker).toBeGreaterThan(0);
});

test("带上下文的委派：看板里只看到它自己的部分，结论回到发起方", async ({ page }) => {
  const parent = await openNewSession(page);
  await send(page, "带上下文委派一个子会话去核对");
  await expect(page.getByText("已经交给一个带着当前对话的子会话去核对。")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("收到汇报，侧线结论已经回来了。")).toBeVisible({ timeout: 30_000 });
  await shot(page, "07-delegate-with-context-parent");

  // 委派卡同样随过程收起：展开发起委派的那个回合（第一个）。
  await page.getByRole("button", { name: /展开过程/ }).first().click();
  // 子 Agent 在看板上：侧栏的「已结束」进看板，点它进子会话详情。
  await page.getByRole("region", { name: "后台任务" }).getByRole("button", { name: /已结束/ }).click();
  await page.getByRole("complementary", { name: "右侧面板" }).locator('[data-kind="session"]').filter({ hasText: "核对助手" }).getByRole("button", { name: "核对助手" }).click();
  // 三种分叉同一种展示：复制来的历史在切点分隔行之上，默认收起，发起方的原话不出现在子会话详情里。
  const dock = page.getByRole("complementary", { name: "右侧面板" });
  await expect(dock.locator('[data-slot="fork-boundary"]')).toContainText("复制自");
  await expect(page.getByText("核对完毕", { exact: false })).toBeVisible();
  await expect(dock.getByText("带上下文委派一个子会话去核对", { exact: true })).toHaveCount(0);
  await shot(page, "08-delegate-with-context-board");
  // 委派不进侧栏。
  expect((await backend.sessions()).map((s) => s.session_type)).not.toContain("delegated");
  expect(parent).toBeGreaterThan(0);
});
