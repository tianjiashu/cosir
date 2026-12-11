import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";
import { DOCK_KEYS, dockCollapse, dockHeader, dockMaximize, dockPanel, dockPicker, dockResize, dockStoreState, dockTab, dockToggle, openDockFiles } from "./dock-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";
import { appKeys } from "./app-keys";

/**
 * 右侧停靠区的边界：宽度随窗口与侧栏收敛、键盘与鼠标拖宽、快捷键开合、标签组按会话（跨工作区也是）、提议草稿随
 * 关闭与切换保留，以及铺满后侧栏开关的位置。工作区与会话用路由夹具拼出两个工作区（7、8）。
 */

const session = (session_id: number, workspace_id: number) => ({
  session_id, workspace_id, title: `会话${session_id}`, session_type: "user",
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});

async function fixture(page: Page, request: APIRequestContext) {
  await request.post(`${origin}/__test__/reset`);
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem("cosir:last-workspace", JSON.stringify({ state: { workspaceId: 7 }, version: 0 }));
  });
  await stubWorkspaceFiles(page, { directories: { "": ["docs", "src"] } });
  await page.route(`${origin}/workspaces`, route => route.fulfill({ json: [7, 8].map(id => ({
    workspace_id: id, name: `工作区${id}`, root_path: `/workspace/${id}`,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  })) }));
  await page.route(`${origin}/workspaces/7/sessions`, route => route.fulfill({ json: [session(100, 7), session(101, 7)] }));
  await page.route(`${origin}/workspaces/8/sessions`, route => route.fulfill({ json: [session(200, 8)] }));
  for (const [id, workspace] of [[100, 7], [101, 7], [200, 8]]) {
    await page.route(`${origin}/sessions/${id}`, route => route.fulfill({ json: session(id, workspace) }));
    // 对话 state 与 Session 长订阅由模拟后端持有：订阅需要常驻连接，路由夹具无法保持。
    await seedState(request, id, id === 100 ? proposalState() : { title: "测试对话", messages: [], activity: null });
  }
}

/** 会话 100 里的一次配置提议（子 Agent 条目）：「配置变更」标签读它，表单就是配置页的子 Agent 表单。 */
function proposalState() {
  const display = {
    kind: "configuration-proposal", title: "审阅提议", secrets: [],
    items: [{ id: "i1", type: "agent", action: "add", scope: "workspace", target: "reviewer", payload: {
      agent_id: "reviewer", role: "审查", description: "保留这份编辑", system_prompt: "检查代码", allowed_tool_groups: null, max_steps: null, model_config_id: null,
    }, preview: {}, secret_slots: [] }],
  };
  return completedState(1, { id: "u1", parts: [{ type: "text", text: "建一个审查子 Agent" }] }, [
    { type: "tool-call", toolCallId: "draft", toolName: "propose_configuration", status: "completed", awaitingUser: false, args: {}, displayData: display } as TransportMessagePart,
    { type: "text", text: "提议在下面。", body: true },
  ]);
}

const PROPOSAL_TAB = "配置变更 · 审阅提议";
const PROPOSAL_KEY = DOCK_KEYS.proposal("draft");
const reviewButton = (page: Page) => page.locator('[data-slot="configuration-proposal-card"]').getByRole("button", { name: "在面板中审阅" });

/** 从会话 100 的提议卡打开「配置变更」标签：交互经过真实布局与路由，不发起模型运行或配置写入。 */
async function openProposal(page: Page) {
  await reviewButton(page).click();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
}

const switchDialog = (page: Page) => page.getByRole("dialog");
const sessionRow = (page: Page, id: number) => page.getByRole("treeitem", { name: `会话${id}`, exact: true });
const sidebarToggle = (page: Page) => page.getByRole("button", { name: "切换侧栏", exact: true });

/**
 * 侧栏开关所在那一行拖动区：侧栏头部、页头，或铺满时的停靠区头部。它必须是所在行拖动区的后代：Electron 按 DOM 顺序
 * 合并拖动区，做成跨列浮层会被后面的拖动区盖掉而点不动，而 Playwright 不认拖动区，只能这样守住结构。
 */
const dragRowOf = (page: Page) => sidebarToggle(page).evaluate((element) => {
  const row = element.closest(".app-drag-region");
  if (row?.getAttribute("data-slot") === "dock-header") return "dock-header";
  return row?.closest("aside") ? "sidebar" : row?.tagName === "HEADER" ? "page-header" : "none";
});

test.beforeEach(async ({ page, request }) => fixture(page, request));

test("窗口和侧栏变化限制实际宽度，End 和鼠标拖动均保留主区；侧栏开关收起展开同一位置", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/sessions/100");
  await openProposal(page);
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveCSS("corner-shape", "superellipse(1.5)");
  const resize = dockResize(page);
  await resize.focus();
  await page.keyboard.press("End");
  for (const width of [1280, 1025, 960, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => (await page.getByRole("main").boundingBox())!.width).toBeGreaterThanOrEqual(399);
    const panel = (await dockPanel(page).boundingBox())!;
    expect(panel.x + panel.width).toBeLessThanOrEqual(width + 1);
  }
  const togglePosition = (await sidebarToggle(page).boundingBox())!;
  await expect(sidebarToggle(page)).toHaveAttribute("aria-expanded", "true");
  expect(await dragRowOf(page)).toBe("sidebar");
  await sidebarToggle(page).click();
  await expect(sidebarToggle(page)).toHaveAttribute("aria-expanded", "false");
  expect(await dragRowOf(page)).toBe("page-header");
  await expect.poll(async () => (await page.locator("aside").first().boundingBox())?.width ?? 0).toBe(0);
  expect(await sidebarToggle(page).boundingBox()).toEqual(togglePosition);
  // 分隔条报告的是渲染后的实际宽度（偏好被窗口收窄时也一样）。
  await expect.poll(async () => Number(await resize.getAttribute("aria-valuenow")) - (await dockPanel(page).boundingBox())!.width).toBeLessThanOrEqual(1);
  const grip = (await resize.boundingBox())!;
  await page.mouse.move(grip.x + grip.width / 2, grip.y + 100);
  await page.mouse.down();
  await page.mouse.move(0, grip.y + 100);
  await page.mouse.up();
  await sidebarToggle(page).click();
  await expect(sidebarToggle(page)).toHaveAttribute("aria-expanded", "true");
  await expect.poll(async () => (await page.locator("aside").first().boundingBox())!.width).toBe(288);
  await expect.poll(async () => (await page.getByRole("main").boundingBox())!.width).toBeGreaterThanOrEqual(399);
  await page.screenshot({ path: testInfo.outputPath("bounded-dock.png") });
});

test("键盘拖宽：方向键按步长调宽度并写入偏好", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/sessions/100");
  await openProposal(page);
  const resize = dockResize(page);
  const before = Number(await resize.getAttribute("aria-valuenow"));
  await resize.focus();
  // 面板在右侧：向左拖是变宽。
  await page.keyboard.press("ArrowLeft");
  await expect.poll(async () => Number(await resize.getAttribute("aria-valuenow"))).toBeGreaterThan(before);
  const widened = Number(await resize.getAttribute("aria-valuenow"));
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await expect.poll(async () => Number(await resize.getAttribute("aria-valuenow"))).toBeLessThan(widened);
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem("cosir:layout") ?? "null")?.state?.dockWidth);
  expect(stored).toBe(Number(await resize.getAttribute("aria-valuenow")));
});

/** 侧栏收起有过渡动画：等位置连续两次一样再取，机器忙时才不会量到半路上。 */
async function settledBox(target: Locator) {
  let previous = await target.boundingBox();
  await expect.poll(async () => {
    const current = await target.boundingBox();
    const still = JSON.stringify(current) === JSON.stringify(previous);
    previous = current;
    return still;
  }, { intervals: [100] }).toBe(true);
  return previous!;
}

test("铺满且侧栏收起时，侧栏开关在停靠区头部，位置与页头上相同", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/sessions/100");
  await openProposal(page);
  await sidebarToggle(page).click();
  await expect(sidebarToggle(page)).toHaveAttribute("aria-expanded", "false");
  expect(await dragRowOf(page)).toBe("page-header");
  const inPageHeader = await settledBox(sidebarToggle(page));

  await dockMaximize(page).click();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(sidebarToggle(page)).toBeVisible();
  expect(await dragRowOf(page)).toBe("dock-header");
  // 停靠区头部带 1px 底线（页头没有），开关垂直居中时差 0.5px，容差 1px。
  const inDockHeader = await settledBox(sidebarToggle(page));
  expect(Math.abs(inDockHeader.x - inPageHeader.x)).toBeLessThanOrEqual(1);
  expect(Math.abs(inDockHeader.y - inPageHeader.y)).toBeLessThanOrEqual(1);
  await expect(dockHeader(page).getByRole("button", { name: "切换侧栏", exact: true })).toHaveCount(1);
  await page.screenshot({ path: testInfo.outputPath("maximized-sidebar-collapsed.png") });

  // 侧栏展开后开关回到侧栏头部，停靠区头部不再渲染它。
  await sidebarToggle(page).click();
  expect(await dragRowOf(page)).toBe("sidebar");
  await expect(dockHeader(page).getByRole("button", { name: "切换侧栏", exact: true })).toHaveCount(0);
});

test("收起保留编辑；切到其他工作区的会话不确认、显示那个会话自己的标签组，切回原样恢复", async ({ page }) => {
  await page.goto("/sessions/100");
  await openProposal(page);
  await page.getByRole("textbox", { name: "描述", exact: true }).fill("新的草稿内容");
  await dockCollapse(page).click();
  await expect(dockPanel(page)).toBeHidden();
  await expect(switchDialog(page)).toHaveCount(0);
  await dockToggle(page).click();
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveValue("新的草稿内容");

  await sessionRow(page, 200).click();
  await expect(page).toHaveURL(/\/sessions\/200$/);
  await expect(switchDialog(page)).toHaveCount(0);
  // 开合是全局的，标签组按会话：会话 200 没有标签，显示选择页。
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockPicker(page)).toBeVisible();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveCount(0);

  await sessionRow(page, 100).click();
  await expect(page).toHaveURL(/\/sessions\/100$/);
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveValue("新的草稿内容");
  expect((await dockStoreState(page)).bySession).toEqual({ 100: { order: [PROPOSAL_KEY], active: PROPOSAL_KEY } });
});

test("同工作区另一会话没有这个标签；去配置页面板隐藏；关闭不确认，编辑在提议草稿里，从卡片重新打开仍在", async ({ page }) => {
  await page.goto("/sessions/100");
  await openProposal(page);
  await page.getByRole("textbox", { name: "描述", exact: true }).fill("关闭前的编辑");
  await sessionRow(page, 101).click();
  await expect(page).toHaveURL(/\/sessions\/101$/);
  await expect(switchDialog(page)).toHaveCount(0);
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveCount(0);
  await page.getByRole("button", { name: "系统配置", exact: true }).click();
  await expect(page).toHaveURL(/\/configuration\//);
  await expect(dockPanel(page)).toBeHidden();

  await sessionRow(page, 100).click();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
  await dockTab(page, PROPOSAL_TAB).hover();
  await page.getByRole("button", { name: `关闭 ${PROPOSAL_TAB}`, exact: true }).click();
  await expect(switchDialog(page)).toHaveCount(0);
  expect((await dockStoreState(page)).bySession[100]).toEqual({ order: [], active: null });
  await reviewButton(page).click();
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveValue("关闭前的编辑");
});

test("命令面板跳到其他工作区的会话：开合保持，各会话的标签组互不影响", async ({ page }) => {
  await page.goto("/sessions/100");
  await openProposal(page);
  await page.getByRole("navigation", { name: "当前位置" }).click();
  await page.keyboard.press((await appKeys(page)).shortcut("commandPalette"));
  await page.getByRole("dialog", { name: "命令面板" }).getByRole("combobox").fill("会话200");
  await page.getByRole("option", { name: /会话200/ }).click();
  await expect(page).toHaveURL(/\/sessions\/200$/);
  await expect(switchDialog(page)).toHaveCount(0);
  await expect(dockPicker(page)).toBeVisible();
  await openDockFiles(page);

  await page.getByRole("navigation", { name: "当前位置" }).click();
  await page.keyboard.press((await appKeys(page)).shortcut("commandPalette"));
  await page.getByRole("dialog", { name: "命令面板" }).getByRole("combobox").fill("会话100");
  await page.getByRole("option", { name: /会话100/ }).click();
  await expect(page).toHaveURL(/\/sessions\/100$/);
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
  await expect(dockTab(page, "文件")).toHaveCount(0);
  expect((await dockStoreState(page)).bySession).toEqual({
    100: { order: [PROPOSAL_KEY], active: PROPOSAL_KEY },
    200: { order: [DOCK_KEYS.files], active: DOCK_KEYS.files },
  });
});

test("切换右侧面板快捷键收起与展开，展开回到原来的标签", async ({ page }) => {
  await page.goto("/sessions/100");
  await openProposal(page);
  const shortcut = (await appKeys(page)).shortcut("toggleDock");
  await page.keyboard.press(shortcut);
  await expect(dockPanel(page)).toBeHidden();
  await expect(dockToggle(page)).toBeVisible();
  await page.keyboard.press(shortcut);
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
});
