import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { BrowserTabSummary } from "@/electron/shared/host-contract";
import type { BackgroundTaskEntry } from "@/lib/assistant/contract";
import { appKeys } from "./app-keys";
import { API_ORIGIN as origin } from "./e2e-env";
import { installFakeDesktopHost, pushBrowserState } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 回复正文里的实体引用：会话、子 Agent、用户终端、后台命令、网页标签。引用照常显示、状态跟着实时变化，点击跳到对象本身；对象
 * 没了或不属于眼前这个会话时，点了提示一句、不跳走。
 */

const SESSION_ID = 42;
const reply = (page: Page) => page.locator('main [data-role="assistant"]').last();
const reference = (page: Page, name: string) => reply(page).locator('[data-slot="entity-reference"]', { hasText: name });
/** 状态画在伪元素里（不进选区与复制），按属性断言。 */
const status = (page: Page, name: string) => reference(page, name).locator("xpath=following-sibling::*[1][@data-entity-status]");

const toast = (page: Page, text: string) => page.locator("[data-sonner-toast]").getByText(text, { exact: true });

async function seedReply(request: APIRequestContext, text: string) {
  await seedState(request, SESSION_ID, completedState(
    1,
    { id: "user-1", parts: [{ type: "text", text: "进展如何" }] },
    [{ type: "text", text, status: "completed", finalReply: true }],
  ));
}

function tab(tabId: string, title: string, sessionId = SESSION_ID): BrowserTabSummary {
  return { tabId, sessionId, displaySessionId: sessionId, createdBy: "agent", openerId: null, url: `https://example.com/${tabId}`, title, loading: false, crashed: false, dialog: null, agentBusy: false, operation: null };
}

function command(toolCallId: string, overrides: Partial<Extract<BackgroundTaskEntry, { kind: "command" }>> = {}): BackgroundTaskEntry {
  return { kind: "command", turn: 1, inherited: false, sessionId: null, outstanding: null, subtasks: null, toolCallId, label: "npm run dev", status: "running", startedAt: new Date().toISOString(), endedAt: null, ...overrides };
}

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "主会话" } });
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 9, title: "重构登录" } });
});

test("会话引用跳到那个会话；会话没了、写坏了或就是自己，点了各有提示", async ({ page, request }) => {
  await seedReply(request, "改动在 [重构登录](#session/9) 里，[不存在的](#session/777)、[写坏的](#session/session_9)、[自己](#session/42)。");
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(reply(page).locator('[data-slot="entity-reference"]')).toHaveCount(4);

  // 对方在跑时写出状态，答完只进悬停提示。
  const other = completedState(1, { id: "user-9", parts: [{ type: "text", text: "重构" }] }, [{ type: "text", text: "好了", status: "completed", finalReply: true }]);
  await seedState(request, 9, { ...other, activity: { ...other.activity!, status: "running", endReason: null } });
  await expect(status(page, "重构登录")).toHaveAttribute("data-entity-status", "运行中");
  await seedState(request, 9, other);
  await expect(status(page, "重构登录")).toHaveCount(0);
  await expect(reference(page, "重构登录")).toHaveAttribute("title", "打开会话 · 已完成");

  await reference(page, "不存在的").click();
  await expect(toast(page, "会话不存在或已删除")).toHaveCount(1);
  await reference(page, "写坏的").click();
  await expect(toast(page, "会话不存在或已删除")).toHaveCount(2);
  await reference(page, "自己").click();
  await expect(toast(page, "已经在这个会话里")).toBeVisible();

  // 键盘同样能打开。
  await reference(page, "重构登录").focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/sessions\/9$/);

  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(reference(page, "重构登录")).toBeVisible();
  await request.delete(`${origin}/sessions/9`);
  await reference(page, "重构登录").click();
  await expect(toast(page, "会话不存在或已删除")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/sessions/${SESSION_ID}$`));
});

test("子 Agent 引用打开它在后台任务里的详情", async ({ page, request }) => {
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 501, title: "查依赖", sessionType: "delegated" } });
  await page.route(`${origin}/sessions/501`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), session_type: "delegated" } });
  });
  await seedReply(request, "子 Agent [查依赖的那个](#session/501) 已完成。");
  await page.goto(`/sessions/${SESSION_ID}`);
  await reference(page, "查依赖的那个").click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${SESSION_ID}$`));
  // 页头用会话自己的标题，不用 Agent 在句子里的叫法。
  await expect(page.locator("aside[data-dock-panel]").getByText("查依赖", { exact: true }).first()).toBeVisible();
});

test("终端引用亮出那个终端并跟着状态变；命令引用定位到后台任务", async ({ page, request }) => {
  const created = async () => (await (await request.post(`${origin}/sessions/${SESSION_ID}/terminal/sessions`, { data: { shell: "auto" } })).json()).terminalSessionId as string;
  await seedReply(request, "占位");
  const [first, second] = [await created(), await created()];
  await request.post(`${origin}/__test__/seed-background-tasks`, { data: { sessionId: SESSION_ID, entries: [command("call_dev")] } });
  await seedReply(request, `测试在 [测试终端](#terminal/${second})，开发服务是 [dev server](#terminal/call_dev)，旧的 [已丢失](#terminal/term_gone)。`);
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(reply(page).locator('[data-slot="entity-reference"]')).toHaveCount(3);
  await reference(page, "已丢失").click();
  await expect(toast(page, "终端或命令已结束，找不到了")).toBeVisible();

  // 终端开着是常态，不写状态；里面有命令在跑才写。
  await expect(status(page, "测试终端")).toHaveCount(0);
  await request.post(`${origin}/__test__/terminal/command`, { data: { sessionId: SESSION_ID, terminalSessionId: second, running: true } });
  await expect(status(page, "测试终端")).toHaveAttribute("data-entity-status", "运行中");
  await reference(page, "测试终端").click();
  await expect(page.getByRole("tab", { name: "终端 2" })).toHaveAttribute("aria-selected", "true");
  expect(first).not.toBe(second);

  await expect(status(page, "dev server")).toHaveAttribute("data-entity-status", "运行中");
  await reference(page, "dev server").click();
  await expect(page.getByRole("tab", { name: "后台任务" })).toHaveAttribute("aria-selected", "true");
  await request.post(`${origin}/__test__/seed-background-tasks`, { data: { sessionId: SESSION_ID, entries: [command("call_dev", { status: "completed", endedAt: new Date().toISOString() })] } });
  await expect(status(page, "dev server")).toHaveCount(0);
  await expect(reference(page, "dev server")).toHaveAttribute("title", "查看后台命令：npm run dev · 已结束");
});

test("网页引用切到那个标签；关掉后、以及别的会话的标签都只提示、不跳走", async ({ page, request }) => {
  await seedReply(request, "看 [预览页](#tab/t5)，别人的 [外部页](#tab/t6)。");
  await installFakeDesktopHost(page, { browser: { state: { tabs: [tab("t4", "首页"), tab("t5", "预览"), tab("t6", "别处", 9)], downloads: [] } } });
  await page.goto(`/sessions/${SESSION_ID}`);
  await reference(page, "外部页").click();
  await expect(toast(page, "网页已关闭，或不在这个会话里")).toHaveCount(1);
  await expect(page.getByRole("tablist", { name: "右侧面板标签" })).toHaveCount(0);
  await reference(page, "预览页").click();
  await expect(page.getByRole("tablist", { name: "右侧面板标签" }).getByRole("tab", { name: "预览" })).toHaveAttribute("aria-selected", "true");
  await pushBrowserState(page, { tabs: [tab("t4", "首页")], downloads: [] });
  await reference(page, "预览页").click();
  await expect(toast(page, "网页已关闭，或不在这个会话里")).toHaveCount(2);
});

// 目的：内部地址与实时状态不带出应用；潜在缺陷：粘贴到别处多出 `#session/9` 或「运行中」。
test("复制回复只有文字，脚注与普通链接照旧", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${origin}/__test__/seed-background-tasks`, { data: { sessionId: SESSION_ID, entries: [command("call_dev")] } });
  await seedReply(request, "见 [重构登录](#session/9) 与 [服务](#terminal/call_dev)，[官网](https://example.com/)，注[^1]。\n\n[^1]: 说明");
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(status(page, "服务")).toHaveAttribute("data-entity-status", "运行中");
  await reply(page).hover();
  await reply(page).getByRole("button", { name: "复制回复" }).click();
  const copied = () => page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const read = async (type: string) => (await item.getType(type)).text();
    return { text: await read("text/plain"), html: await read("text/html") };
  });
  await expect.poll(async () => (await copied()).text).toContain("见 重构登录 与 服务，官网");
  const { html } = await copied();
  expect(html).not.toMatch(/#session|#terminal|运行中/);
  expect(html).toContain("https://example.com/");
  // 原生复制（⌘C）与拖动不经应用接管：DOM 里本来就不能有内部地址。
  await reply(page).locator('[data-slot="prose-part"]').first().evaluate((element) => getSelection()!.selectAllChildren(element));
  await page.keyboard.press((await appKeys(page)).editing("mod+c"));
  await expect.poll(async () => (await copied()).html).toContain("重构登录");
  expect((await copied()).html).not.toMatch(/#session|#terminal/);
  // 脚注仍是页内跳转，没有被当成引用。
  await expect(reply(page).locator('[data-slot="entity-reference"]')).toHaveCount(2);
  await expect(reply(page).locator('a[href^="#user-content-fn"]').first()).toBeVisible();
});
