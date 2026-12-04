import { expect, test, type Page } from "@playwright/test";
import type { BrowserDialog, BrowserDownload, BrowserState, BrowserTabSummary } from "@/electron/shared/host-contract";
import { fakeBrowserCalls, installFakeDesktopHost, pushBrowserState } from "./fake-desktop-host";
import { API_ORIGIN as api } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 网页是停靠区的顶层标签：提示条、下载条、新开与关闭、子 Agent 的网页显示在父会话页上。只验证渲染进程
 * 交给宿主的参数与界面投影；宿主是替身（`live` 时开关网页会改写替身状态），真实的标签、弹窗与下载行为由桌面 E2E 覆盖。
 */

function tab(tabId: string, title: string, dialog: BrowserDialog | null, sessionId = 100): BrowserTabSummary {
  return { tabId, sessionId, displaySessionId: sessionId, createdBy: "agent", openerId: null, url: `https://example.com/${tabId}`, title, loading: false, crashed: false, dialog, agentBusy: false, operation: null };
}

function download(id: string, sessionId: number, filename: string, displaySessionId = sessionId): BrowserDownload {
  return { id, sessionId, displaySessionId, tabId: "t9", filename, path: `/ws/.cosir/downloads/${filename}`, state: "completed", stalled: false, receivedBytes: 10, totalBytes: 10 };
}

const dockTabs = (page: Page) => page.getByRole("tablist", { name: "右侧面板标签" });

/** 打开会话 100 并展开停靠区；给了 `tabName` 时激活那个网页标签。 */
async function openDock(page: Page, state: BrowserState, options: { failAnswer?: boolean; live?: boolean; tabName?: string } = {}) {
  const { tabName, ...browser } = options;
  await installFakeDesktopHost(page, { browser: { state, ...browser } });
  await page.goto("/sessions/100");
  await page.getByRole("button", { name: "打开右侧面板" }).click();
  if (tabName) await dockTabs(page).getByRole("tab", { name: tabName }).click();
}

async function addBrowserTab(page: Page) {
  await page.getByRole("button", { name: "添加内容" }).click();
  await page.getByRole("menuitem", { name: "浏览器" }).click();
}

const browserContext = (displaySessionId: number) => ({ json: { limits: { per_session: 4, total: 10 }, download_dir: "/tmp", display_session_id: displaySessionId } });

test.beforeEach(async ({ request }) => {
  await request.post(`${api}/__test__/reset`);
  await request.post(`${api}/__test__/seed-session`, { data: { sessionId: 100, title: "浏览器会话" } });
});

test("弹窗提示条按弹窗 id 作答：prompt 接受带输入、取消只有 accept:false；confirm 可取消；alert 只有确定", async ({ page }) => {
  await openDock(page, {
    tabs: [
      tab("t1", "提示页", { id: 11, type: "alert", message: "保存成功", defaultText: "" }),
      tab("t2", "确认页", { id: 12, type: "confirm", message: "确定删除？", defaultText: "" }),
      tab("t3", "输入页", { id: 13, type: "prompt", message: "你的名字", defaultText: "张三" }),
    ],
    downloads: [],
  }, { tabName: "输入页" });
  const banner = page.getByTestId("browser-dialog-banner");

  await expect(banner.getByLabel("弹窗输入")).toHaveValue("张三");
  await banner.getByLabel("弹窗输入").fill("李四");
  await banner.getByRole("button", { name: "确定" }).click();
  await banner.getByRole("button", { name: "取消" }).click();

  await dockTabs(page).getByRole("tab", { name: "确认页" }).click();
  await expect(banner).toContainText("确定删除？");
  await banner.getByRole("button", { name: "取消" }).click();

  await dockTabs(page).getByRole("tab", { name: "提示页" }).click();
  await expect(banner).toContainText("保存成功");
  await expect(banner.getByRole("button", { name: "取消" })).toHaveCount(0);
  await banner.getByRole("button", { name: "确定" }).click();

  await expect.poll(() => fakeBrowserCalls(page)).toEqual([
    { method: "answerDialog", args: ["t3", 13, { accept: true, text: "李四" }] },
    { method: "answerDialog", args: ["t3", 13, { accept: false }] },
    { method: "answerDialog", args: ["t2", 12, { accept: false }] },
    { method: "answerDialog", args: ["t1", 11, { accept: true }] },
  ]);
});

test("作答失败时提示用户，提示条留着可以再答", async ({ page }) => {
  await openDock(page, { tabs: [tab("t1", "确认页", { id: 5, type: "confirm", message: "继续？", defaultText: "" })], downloads: [] }, { failAnswer: true, tabName: "确认页" });
  const banner = page.getByTestId("browser-dialog-banner");
  await banner.getByRole("button", { name: "确定" }).click();
  await expect(page.getByText("回答网页弹窗失败")).toBeVisible();
  await expect(banner.getByRole("button", { name: "确定" })).toBeEnabled();
});

// 潜在缺陷：子 Agent 网页里的下载只在子会话里能看到，而子会话没有自己的页。
test("下载条按显示会话聚合：自己的与子 Agent 的下载都在（触发标签已关闭也在），别的会话的不在；按下载 id 在文件夹中显示", async ({ page }) => {
  await openDock(page, {
    tabs: [tab("t1", "甲的页面", null), tab("t2", "别的会话", null, 101)],
    downloads: [download("d1", 100, "report.pdf"), download("d2", 101, "other.zip"), download("d3", 500, "child.csv", 100)],
  }, { tabName: "甲的页面" });
  const bar = page.getByRole("region", { name: "下载" });
  await expect(bar).toContainText("child.csv");
  await bar.getByRole("button", { name: "全部 2 个" }).click();
  await expect(bar).toContainText("report.pdf");
  await expect(bar).not.toContainText("other.zip");

  await bar.getByRole("button", { name: "在文件夹中显示 report.pdf" }).click();
  await expect.poll(() => fakeBrowserCalls(page)).toEqual([{ method: "revealDownload", args: ["d1"] }]);
});

// 目的：用户能看出页面变化是 Agent 在做；潜在缺陷：执行中的标签没有标记，或提示条盖过了待答的弹窗。
test("Agent 正在操作的网页在标签上有标记，网页上方显示提示；弹窗优先", async ({ page }) => {
  await openDock(page, {
    tabs: [{ ...tab("t1", "弹窗页", { id: 3, type: "alert", message: "hi", defaultText: "" }), agentBusy: true }, { ...tab("t2", "商品页", null), agentBusy: true }],
    downloads: [],
  }, { tabName: "商品页" });
  await expect(page.getByRole("status").filter({ hasText: "Agent 正在操作这个页面" })).toBeVisible();
  await expect(dockTabs(page).getByRole("tab", { name: "商品页" }).getByLabel("Agent 正在操作")).toBeVisible();
  await dockTabs(page).getByRole("tab", { name: "弹窗页" }).click();
  await expect(page.getByTestId("browser-dialog-banner")).toBeVisible();
  await expect(page.getByText("Agent 正在操作这个页面")).toHaveCount(0);
});

test("未知输入状态提示检查页面并保留关闭入口，不显示正在操作", async ({ page }) => {
  await openDock(page, { tabs: [{ ...tab("t1", "待检查页", null), operation: "unknown" }], downloads: [] }, { tabName: "待检查页" });
  await expect(page.getByRole("status").filter({ hasText: "页面操作尚未确认结束" })).toBeVisible();
  await expect(page.getByText("Agent 正在操作这个页面")).toHaveCount(0);
  await dockTabs(page).getByRole("tab", { name: "待检查页" }).hover();
  await expect(page.getByRole("button", { name: "关闭 待检查页" })).toBeEnabled();
});

test("「+ → 浏览器」在当前会话新开空白页并激活、焦点在地址栏；已有空白页时只激活它；关掉标签即请宿主关闭网页", async ({ page, request }) => {
  await request.post(`${api}/__test__/seed-session`, { data: { sessionId: 101, title: "另一个会话" } });
  await page.route("**/sessions/100/browser-context", (route) => route.fulfill(browserContext(100)));
  await page.route("**/sessions/101/browser-context", (route) => route.fulfill(browserContext(101)));
  await openDock(page, { tabs: [tab("t100", "甲的页面", null, 100), tab("t101", "乙的页面", null, 101)], downloads: [] }, { live: true });
  await expect(dockTabs(page).getByRole("tab", { name: "甲的页面" })).toBeVisible();
  await expect(dockTabs(page).getByRole("tab", { name: "乙的页面" })).toHaveCount(0);
  const calls = async (method: string) => (await fakeBrowserCalls(page)).filter((call) => call.method === method).map((call) => call.args[0]);

  await addBrowserTab(page);
  await expect.poll(() => calls("browser.open")).toEqual([100]);
  await expect(dockTabs(page).getByRole("tab", { name: "新标签页" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("网址")).toBeFocused();

  // 反复点不会堆出空白页。
  await dockTabs(page).getByRole("tab", { name: "甲的页面" }).click();
  await addBrowserTab(page);
  await expect(dockTabs(page).getByRole("tab", { name: "新标签页" })).toHaveAttribute("aria-selected", "true");
  expect(await calls("browser.open")).toEqual([100]);

  // 换到另一个会话：标签条是它的，新开的网页开在它名下。
  await page.getByRole("treeitem", { name: "另一个会话", exact: true }).click();
  await expect(page).toHaveURL(/sessions\/101$/);
  await expect(dockTabs(page).getByRole("tab", { name: "乙的页面" })).toBeVisible();
  await expect(dockTabs(page).getByRole("tab", { name: "甲的页面" })).toHaveCount(0);
  await addBrowserTab(page);
  await expect.poll(() => calls("browser.open")).toEqual([100, 101]);

  await dockTabs(page).getByRole("tab", { name: "新标签页" }).hover();
  await page.getByRole("button", { name: "关闭 新标签页" }).click();
  await expect.poll(() => calls("browser.close")).toEqual(["fake-tab-2"]);
  await expect(dockTabs(page).getByRole("tab", { name: "新标签页" })).toHaveCount(0);
});

function pageCard(tabId: string, title: string) {
  return completedState(3, { id: "command", parts: [{ type: "text", text: "看看那个页面" }] }, [
    { presentation: "activity", type: "tool-call", toolCallId: "page-call", toolName: "browser_navigate", args: { url: `https://example.com/${tabId}` }, status: "completed", awaitingUser: false, displayData: { kind: "browser-page", tab_id: tabId, url: `https://example.com/${tabId}`, title } },
    { type: "text", text: "已打开。" },
  ] as never);
}

/** 子 Agent（会话 500）开的网页，显示在会话 100 的页上。 */
function childTab(overrides: Partial<BrowserTabSummary> = {}): BrowserTabSummary {
  return { ...tab("t-child", "子 Agent 的页面", null, 500), displaySessionId: 100, ...overrides };
}

// 目的：子 Agent 的网页就在父会话的标签条上，卡片「打开」只在本会话标签条上激活它；潜在缺陷：「打开」把面板切到
// 别的会话、父会话自己的网页因此看不见。
test("子 Agent 的网页出现在父会话标签条上并带角标；卡片「打开」就地激活它，父会话的网页仍在", async ({ page, request }) => {
  await seedState(request, 100, pageCard("t-child", "子 Agent 的页面"));
  await openDock(page, { tabs: [tab("t100", "甲的页面", null, 100), childTab(), tab("t101", "乙的页面", null, 101)], downloads: [] });
  await expect(dockTabs(page).getByRole("tab", { name: "子 Agent 的页面" }).getByLabel("由子 Agent 打开")).toBeVisible();
  await expect(dockTabs(page).getByRole("tab", { name: "乙的页面" })).toHaveCount(0);

  await page.getByRole("button", { name: "打开网页 https://example.com/t-child" }).click();
  await page.getByRole("button", { name: "打开网页：子 Agent 的页面" }).click({ force: true });
  await expect(dockTabs(page).getByRole("tab", { name: "子 Agent 的页面" })).toHaveAttribute("aria-selected", "true");
  await expect(dockTabs(page).getByRole("tab", { name: "甲的页面" })).toBeVisible();
});

// 潜在缺陷：分叉继承来的卡片指向来源会话的网页，点「打开」悄悄把停靠区切到别处。
test("网页不显示在本会话标签条上时，卡片不给「打开」", async ({ page, request }) => {
  await request.post(`${api}/__test__/seed-session`, { data: { sessionId: 101, title: "另一个会话" } });
  await seedState(request, 100, pageCard("t101", "乙的页面"));
  await installFakeDesktopHost(page, { browser: { state: { tabs: [tab("t101", "乙的页面", null, 101)], downloads: [] } } });
  await page.goto("/sessions/100");
  await page.getByRole("button", { name: "打开网页 https://example.com/t101" }).click();
  await expect(page.getByText("乙的页面").first()).toBeVisible();
  await expect(page.getByRole("button", { name: /^打开网页：/ })).toHaveCount(0);
});

// 目的：Agent 新开的网页只追加到标签条，不打断用户；潜在缺陷：推送新网页时自动展开面板或抢走激活项。
test("子 Agent 新开的网页出现在父会话标签条末尾，不展开面板、不抢激活；分叉的网页不进来", async ({ page }) => {
  const own = tab("t100", "甲的页面", null, 100);
  await installFakeDesktopHost(page, { browser: { state: { tabs: [own], downloads: [] } } });
  await page.goto("/sessions/100");

  // 推送新网页时面板收着：不自动展开。
  const fork = tab("t-fork", "分叉的页面", null, 300);
  await pushBrowserState(page, { tabs: [own, fork, childTab()], downloads: [] });
  await expect(page.locator("aside[data-dock-panel]")).toHaveCount(0);

  await page.getByRole("button", { name: "打开右侧面板" }).click();
  await dockTabs(page).getByRole("tab", { name: "甲的页面" }).click();
  await expect(dockTabs(page).getByRole("tab")).toHaveText(["甲的页面", "子 Agent 的页面"]);

  // 面板开着、正看着甲：再来一个子 Agent 网页也只追加在末尾，激活项不变。
  await pushBrowserState(page, { tabs: [own, fork, childTab(), childTab({ tabId: "t-child-2", title: "子 Agent 的第二页" })], downloads: [] });
  await expect(dockTabs(page).getByRole("tab")).toHaveText(["甲的页面", "子 Agent 的页面", "子 Agent 的第二页"]);
  await expect(dockTabs(page).getByRole("tab", { name: "甲的页面" })).toHaveAttribute("aria-selected", "true");
});
