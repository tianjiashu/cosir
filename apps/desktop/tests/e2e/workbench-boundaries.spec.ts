import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN as origin } from "./e2e-env";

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
  await page.route(`${origin}/workspaces`, route => route.fulfill({ json: [7, 8].map(id => ({
    workspace_id: id, name: `工作区${id}`, root_path: `/workspace/${id}`,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
  })) }));
  await page.route(`${origin}/workspaces/7/sessions`, route => route.fulfill({ json: [session(100, 7), session(101, 7)] }));
  await page.route(`${origin}/workspaces/8/sessions`, route => route.fulfill({ json: [session(200, 8)] }));
  for (const [id, workspace] of [[100, 7], [101, 7], [200, 8], [999, 8], [998, 7]]) {
    await page.route(`${origin}/sessions/${id}`, route => route.fulfill({ json: session(id, workspace) }));
    // 对话 state 与 Session 长订阅由模拟后端持有：订阅需要常驻连接，路由夹具无法保持。
    await seedState(request, id, id === 100 ? proposalState() : { title: "测试对话", messages: [], activity: null });
  }
}

/** 会话 100 里的一次配置提议（子 Agent 条目）：工作台「配置变更」标签读它，表单就是配置页的子 Agent 表单。 */
function proposalState() {
  const display = {
    kind: "configuration-proposal", title: "审阅提议", secrets: [],
    items: [{ id: "i1", type: "agent", action: "add", scope: "workspace", target: "reviewer", payload: {
      agent_id: "reviewer", role: "审查", description: "保留这份编辑", system_prompt: "检查代码", allowed_tool_groups: null, max_steps: null, model_config_id: null,
    } }],
  };
  return completedState(1, { id: "u1", parts: [{ type: "text", text: "建一个审查子 Agent" }] }, [
    { type: "tool-call", presentation: "standalone", toolCallId: "draft", toolName: "propose_configuration", status: "completed", awaitingUser: false, args: {}, displayData: display } as TransportMessagePart,
    { type: "text", text: "提议在下面。", finalReply: true },
  ]);
}

/** 只打开会话 100 那次提议的「配置变更」标签，不发起模型运行或配置写入；交互仍经过真实布局与路由。 */
async function seedDrafts(page: Page) {
  await expect(page.getByRole("button", { name: "浏览工作区文件" })).toBeVisible();
  await page.evaluate(async () => {
    const modulePath = "/lib/workbench/workbench-store.ts";
    const { useWorkbenchStore } = await import(modulePath);
    useWorkbenchStore.getState().openConfigurationProposal(7, { sessionId: 100, toolCallId: "draft", title: "审阅提议" });
  });
  await expect(page.getByRole("tab", { name: /审阅提议/ })).toBeVisible();
}

/** 各工作区桶里的标签 id（空桶不列），以及右侧停靠区当前显示的面板。 */
async function state(page: Page) {
  return page.evaluate(async () => {
    const modulePath = "/lib/workbench/workbench-store.ts";
    const dockModulePath = "/lib/layout/dock-store.ts";
    const { useWorkbenchStore } = await import(modulePath);
    const { useDockStore } = await import(dockModulePath);
    const byWorkspace: Record<number, { tabs: { id: string }[] }> = useWorkbenchStore.getState().byWorkspace;
    const tabs = Object.fromEntries(Object.entries(byWorkspace)
      .filter(([, workbench]) => workbench.tabs.length > 0)
      .map(([id, workbench]) => [id, workbench.tabs.map((tab) => tab.id)]));
    return { tabs, panel: useDockStore.getState().panel as string | null };
  });
}

const switchDialog = (page: Page) => page.getByRole("dialog");
const sessionRow = (page: Page, id: number) => page.getByRole("treeitem", { name: `会话${id}`, exact: true });

test.beforeEach(async ({ page, request }) => fixture(page, request));

test("窗口和侧栏变化限制实际宽度，End 和鼠标拖动均保留主区", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/sessions/100");
  await seedDrafts(page);
  await expect(page.getByRole("complementary", { name: "工作台" })).toHaveCSS("corner-shape", "superellipse(1.7)");
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveCSS("corner-shape", "superellipse(1.5)");
  const resize = page.getByRole("separator", { name: "调整工作台宽度" });
  await resize.focus();
  await page.keyboard.press("End");
  for (const width of [1280, 1025, 960, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(async () => (await page.getByRole("main").boundingBox())!.width).toBeGreaterThanOrEqual(399);
    const panel = (await page.getByRole("complementary", { name: "工作台" }).boundingBox())!;
    expect(panel.x + panel.width).toBeLessThanOrEqual(width + 1);
  }
  // 侧栏开关钉在左上角：收起、展开都在同一位置，状态由 aria-expanded 表达；收起即整个隐藏。
  // 它总是所在那一行拖动区的后代（展开时在侧栏头部，收起时在页面头部）：Electron 按 DOM 顺序合并拖动区，
  // 做成跨列浮层会被后面的拖动区盖掉而点不动，而 Playwright 不认拖动区，只能这样守住结构。
  const sidebarToggle = page.getByRole("button", { name: "切换侧栏", exact: true });
  const dragRowOf = () => sidebarToggle.evaluate((element) => {
    const row = element.closest(".app-drag-region");
    return row?.closest("aside") ? "sidebar" : row?.tagName === "HEADER" ? "page-header" : "none";
  });
  const togglePosition = (await sidebarToggle.boundingBox())!;
  await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true");
  expect(await dragRowOf()).toBe("sidebar");
  await sidebarToggle.click();
  await expect(sidebarToggle).toHaveAttribute("aria-expanded", "false");
  expect(await dragRowOf()).toBe("page-header");
  await expect.poll(async () => (await page.locator("aside").first().boundingBox())?.width ?? 0).toBe(0);
  expect(await sidebarToggle.boundingBox()).toEqual(togglePosition);
  await expect(resize).toHaveAttribute("aria-valuenow", "736");
  const grip = (await resize.boundingBox())!;
  await page.mouse.move(grip.x + 3, grip.y + 100);
  await page.mouse.down();
  await page.mouse.move(0, grip.y + 100);
  await page.mouse.up();
  await sidebarToggle.click();
  await expect(sidebarToggle).toHaveAttribute("aria-expanded", "true");
  await expect.poll(async () => (await page.locator("aside").first().boundingBox())!.width).toBe(288);
  await expect.poll(async () => (await page.getByRole("main").boundingBox())!.width).toBeGreaterThanOrEqual(399);
  await page.screenshot({ path: testInfo.outputPath("bounded-workbench.png") });
});

test("收起入口保留编辑；切到其他工作区的会话不确认、不丢草稿，切回原样恢复", async ({ page }) => {
  await page.goto("/sessions/100");
  await seedDrafts(page);
  await page.getByRole("textbox", { name: "描述", exact: true }).fill("新的草稿内容");
  await page.getByRole("button", { name: "收起工作台", exact: true }).click();
  await expect(page.getByRole("complementary", { name: "工作台" })).toHaveCount(0);
  await expect(switchDialog(page)).toHaveCount(0);
  await page.getByRole("button", { name: /工作台，1 个标签，点击打开/ }).click();
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveValue("新的草稿内容");

  await sessionRow(page, 200).click();
  await expect(page).toHaveURL(/\/sessions\/200$/);
  await expect(switchDialog(page)).toHaveCount(0);
  await expect(page.getByRole("complementary", { name: "工作台" })).toHaveCount(0);
  await expect(page.getByRole("tab", { name: /审阅提议/ })).toHaveCount(0);

  await sessionRow(page, 100).click();
  await expect(page).toHaveURL(/\/sessions\/100$/);
  await expect(page.getByRole("tab", { name: /审阅提议/ })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveValue("新的草稿内容");
  expect(await state(page)).toEqual({ tabs: { 7: ["configuration-proposal:100:draft"] }, panel: "workbench" });
});

test("同工作区会话和配置页保留标签；关闭不确认，编辑在提议草稿里，从卡片重新打开仍在", async ({ page }) => {
  await page.goto("/sessions/100");
  await seedDrafts(page);
  await page.getByRole("textbox", { name: "描述", exact: true }).fill("关闭前的编辑");
  await sessionRow(page, 101).click();
  await expect(page).toHaveURL(/\/sessions\/101$/);
  await expect(switchDialog(page)).toHaveCount(0);
  await page.getByRole("button", { name: "系统配置", exact: true }).click();
  await expect(page).toHaveURL(/\/configuration\//);
  await expect(page.getByRole("tab", { name: /审阅提议/ })).toBeVisible();
  await page.getByRole("button", { name: "关闭 审阅提议", exact: true }).click();
  await expect(switchDialog(page)).toHaveCount(0);
  expect((await state(page)).tabs[7]).toBeUndefined();
  await sessionRow(page, 100).click();
  await page.locator('[data-slot="configuration-proposal-card"]').getByRole("button", { name: "在工作台中审阅" }).click();
  await expect(page.getByRole("textbox", { name: "描述", exact: true })).toHaveValue("关闭前的编辑");
});

test("新会话页选择其他工作区和命令面板跳转都不确认，各工作区的工作台互不影响", async ({ page }) => {
  await page.goto("/");
  await seedDrafts(page);
  await page.getByRole("button", { name: "选择工作区，当前 工作区7" }).click();
  await page.getByRole("listbox", { name: "工作区列表" }).getByRole("option", { name: "工作区8 /workspace/8" }).click();
  await expect(page.getByRole("button", { name: "选择工作区，当前 工作区8" })).toBeVisible();
  await expect(switchDialog(page)).toHaveCount(0);
  await expect(page.getByRole("treeitem", { name: "工作区8", exact: true })).toHaveAttribute("aria-current", "true");
  await expect(page.getByRole("tab", { name: /审阅提议/ })).toHaveCount(0);
  // 文件是独立面板，不进工作台的标签桶。
  await page.getByRole("button", { name: "浏览工作区文件" }).click();
  await expect(page.getByRole("complementary", { name: "文件" })).toBeVisible();

  await page.getByRole("navigation", { name: "当前位置" }).click();
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("dialog", { name: "命令面板" }).getByRole("combobox").fill("会话100");
  await page.getByRole("option", { name: /会话100/ }).click();
  await expect(page).toHaveURL(/\/sessions\/100$/);
  await expect(page.getByRole("complementary", { name: "文件" })).toBeVisible();
  await page.getByRole("button", { name: /工作台，1 个标签，点击打开/ }).click();
  await expect(page.getByRole("tab", { name: /审阅提议/ })).toBeVisible();
  // 停靠区是全局的一个选择：工作区 7 的工作台有标签，回到它时仍是刚才选中的文件面板，切到工作台后草稿原样还在。
  expect(await state(page)).toEqual({ tabs: { 7: ["configuration-proposal:100:draft"] }, panel: "workbench" });
});

test("切换工作台快捷键收起与展开当前工作区的工作台", async ({ page }) => {
  await page.goto("/sessions/100");
  await seedDrafts(page);
  // 应用按 navigator.platform（与浏览器所在系统一致）选键位：macOS ⌘⌥B，其他平台 Ctrl+Shift+B。
  const shortcut = process.platform === "darwin" ? "Meta+Alt+KeyB" : "Control+Shift+KeyB";
  await page.keyboard.press(shortcut);
  await expect(page.getByRole("complementary", { name: "工作台" })).toHaveCount(0);
  await page.keyboard.press(shortcut);
  await expect(page.getByRole("complementary", { name: "工作台" })).toBeVisible();
});
