import { mkdirSync } from "node:fs";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { callTool, RealConversationBackend, type ModelScript } from "./real-conversation-backend";

/**
 * 分叉的验收（真实后端 + 脚本化模型）：截至某回合交出去的子 Agent 还没了结时入口置灰并说明原因；了结后分叉，
 * 复制来的历史在切点处默认收起，看板带着继承来的子 Agent（冻结结局），从分叉只能只读打开它、不能停。截图在
 * `test-results/fork-uat/`。
 */

const SHOTS = path.resolve("test-results/fork-uat");

let release = () => {};
const reviewerHold = new Promise<void>((resolve) => { release = resolve; });

const script: ModelScript = ({ input, toolResults, tools }) => {
  // 子会话的任务说明也是一条 <agent_message>，先认子会话的标记。
  if (input.includes("FORK-REVIEWER")) return { content: "审查子：结论是 b.py 有问题。", hold: reviewerHold };
  if (input.includes("FORK-REVIEW")) {
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "reviewer", agent_name: "审查子", message: "FORK-REVIEWER 看 b.py" })
      ?? { content: "父：委派了审查子，等它回报。" };
  }
  if (input.includes("<agent_message")) return { content: "父：收到审查子的汇报。" };
  return { content: "好的。" };
};

const backend = new RealConversationBackend();

test.describe.configure({ timeout: 120_000 });

test.beforeAll(async () => {
  mkdirSync(SHOTS, { recursive: true });
  await backend.start(script, {
    childAgents: [{ agent_id: "reviewer", role: "审查", description: "只读审查", system_prompt: "只读。", allowed_tools: ["read_file"] }],
  });
});

test.afterAll(async () => {
  release();
  await backend.stop();
});

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 });
  await backend.route(page);
});

const shot = (page: Page, name: string) => page.screenshot({ path: path.join(SHOTS, `${name}.png`), animations: "disabled" });

async function settled(sessionId: number, count: number): Promise<void> {
  await expect.poll(async () => {
    const runs = await backend.runs(sessionId);
    return runs.length >= count && !["running", "suspended"].includes(runs.at(-1)!.status);
  }, { timeout: 30_000 }).toBe(true);
}

test("子 Agent 没了结时不能分叉；了结后分叉带着历史、看板与只读的子 Agent", async ({ page }) => {
  const parent = await backend.unstartedSession();
  await page.goto(`/sessions/${parent}`);
  await expect(page.getByLabel("消息输入")).toBeVisible();
  await backend.say(parent, "FORK-REVIEW 请审查");
  await settled(parent, 1);
  await expect(page.getByText("父：委派了审查子，等它回报。", { exact: true })).toBeVisible({ timeout: 30_000 });

  // 子 Agent 还在跑：这条回复的分叉入口置灰，悬停说明原因。
  const fork = page.getByRole("button", { name: "从这里分叉", exact: true }).last();
  await page.locator('[data-role="assistant"]').last().hover();
  await expect(fork).toHaveAttribute("aria-disabled", "true");
  await fork.hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText("截至这里交出去的后台任务还没结束，结束后才能复制这段对话");
  await shot(page, "01-fork-blocked-while-child-runs");

  // 子 Agent 交差：父会话收到汇报开出新回合；之后入口可用。
  release();
  await settled(parent, 2);
  await expect(page.getByText("父：收到审查子的汇报。", { exact: true })).toBeVisible({ timeout: 30_000 });
  const first = page.getByRole("button", { name: "从这里分叉", exact: true }).first();
  await page.locator('[data-role="assistant"]').first().hover();
  await expect(first).not.toHaveAttribute("aria-disabled", "true");
  await first.click();
  await expect(page).not.toHaveURL(new RegExp(`/sessions/${parent}$`), { timeout: 30_000 });

  // 分叉：复制来的历史默认收起在切点分隔行之上。
  const boundary = page.locator('[data-slot="fork-boundary"]');
  await expect(boundary).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("父：委派了审查子，等它回报。", { exact: true })).toHaveCount(0);
  await shot(page, "02-fork-history-collapsed");
  await boundary.getByRole("button", { name: "展开" }).click();
  await expect(page.getByText("父：委派了审查子，等它回报。", { exact: true })).toBeVisible();

  // 继承来的委派在分叉的看板上：点行进只读的子会话视图，不给停止。
  const expand = page.getByRole("button", { name: /展开过程/ });
  for (let guard = 0; guard < 5 && await expand.count(); guard++) await expand.first().click();
  const groups = page.locator('[data-slot="activity-head"][aria-expanded="false"]');
  for (let guard = 0; guard < 10 && await groups.count(); guard++) await groups.first().click();
  await shot(page, "03-fork-history-expanded");
  await page.locator("main").getByRole("button", { name: /^在后台任务中查看：/ }).first().click();
  const workbench = page.getByRole("complementary", { name: "工作台" });
  const header = workbench.locator('[data-slot="board-child-header"]');
  await expect(header).toContainText("审查子");
  await expect(header.locator('[data-slot="board-child-readonly"]')).toHaveText("只读 · 属于其他会话");
  await expect(header.getByRole("button", { name: /停止/ })).toHaveCount(0);
  await expect(workbench.getByText("审查子：结论是 b.py 有问题。", { exact: true })).toBeVisible({ timeout: 30_000 });
  await shot(page, "04-inherited-child-readonly");

  // 返回看板：继承来的子 Agent 在「已结束」里。
  await header.getByRole("button", { name: "返回后台任务" }).click();
  const board = workbench.locator('[data-slot="background-tasks-board"]');
  await expect(board.getByRole("button", { name: "已结束 1" })).toBeVisible();
  await expect(board.locator('[data-kind="session"]')).toContainText("审查子");
  await shot(page, "05-fork-board-inherited-child");
});
