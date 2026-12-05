import { expect, test, type Page } from "@playwright/test";
import type { ObservedMessage } from "../../lib/api/session-observation";
import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
const record = (
  sequence: number,
  patch: Partial<ObservedMessage> = {},
): ObservedMessage => ({
  id: sequence,
  session_id: 42,
  turn: 1,
  inherited: false,
  sequence,
  include_in_context: true,
  project_to_transport: true,
  withdrawn: false,
  created_at: "2026-10-17T01:02:03.123Z",
  updated_at: "2026-10-17T01:02:04.456Z",
  role: "user",
  kind: "user_input",
  content: `消息 ${sequence}：检查上下文记录`,
  ...patch,
});
// 这一回合所属运行的节点：开始早于全部消息行，完成晚于全部消息行。
const TURN_RUN = {
  status: "completed",
  end_reason: "end",
  opened_by: "user",
  error_code: null,
  usage: { input_tokens: 1200, output_tokens: 50, total_tokens: 1250, cache_hit_tokens: 900, cache_write_tokens: 200, cache_miss_tokens: 300, reasoning_tokens: 30 },
  started_at: "2026-10-17T01:02:00.000Z",
  updated_at: "2026-10-17T01:03:00.000Z",
  changes: [
    { at: "2026-10-17T01:02:00.000Z", status: "running", previous_status: null, previous_at: null, end_reason: null, latest: false },
    { at: "2026-10-17T01:03:00.000Z", status: "completed", previous_status: "running", previous_at: "2026-10-17T01:02:00.000Z", end_reason: "end", latest: true },
  ],
};
const fixtures = () => [
  record(0, { role: "system", kind: null, turn: 0, content: "你是本地编程助手。" }),
  record(1),
  record(2, {
    role: "assistant",
    kind: null,
    content: "",
    reasoning_content: "仅在观测中展示的推理原文",
    tool_calls: [
      { id: "call-1", name: "read_file", args: { path: "src/main.py" } },
    ],
    usage: { input_tokens: 1200, output_tokens: 50, total_tokens: 1250, cache_hit_tokens: 900, cache_write_tokens: 200, cache_miss_tokens: 300, reasoning_tokens: 30 },
  }),
  record(3, {
    role: "tool",
    kind: null,
    tool_call_id: "call-1",
    tool_name: "read_file",
    status: "completed",
    content: Array.from(
      { length: 150 },
      (_, i) => `line ${i}: def greet_${i}(): return '只读原始内容'`,
    ).join("\n"),
  }),
  record(4, {
    role: "assistant",
    kind: null,
    include_in_context: false,
    content: "尚未纳入的草稿记录",
  }),
  ...Array.from({ length: 95 }, (_, i) => record(i + 5)),
];
async function mock(page: Page) {
  let messages = fixtures();
  let fail = false;
  let gate: Promise<void> | null = null;
  let release: (() => void) | undefined;
  const requests: URL[] = [];
  await page.route("**/sessions/42/observation*", async (route) => {
    const url = new URL(route.request().url());
    requests.push(url);
    if (gate) await gate;
    if (fail)
      return route.fulfill({
        status: 404,
        json: { detail: { code: "SESSION_NOT_FOUND", message: "会话不存在" } },
      });
    // 按回合查询时只有这一回合的行与它所属运行的节点；不带回合时是整个 Session 的记录。
    const scope = { session_title: "排查登录失败", last_turn: 2 };
    return route.fulfill({
      json: url.searchParams.get("turn")
        ? { ...scope, messages, runs: [TURN_RUN] }
        : { ...scope, messages: [...messages, record(101, { turn: 2, content: "其他回合消息" })], runs: [] },
    });
  });
  return {
    requests,
    append: () => {
      messages = [...messages, record(100, { content: "刷新新增记录" })];
    },
    fail: (value: boolean) => {
      fail = value;
    },
    hold: () => {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    },
    release: () => {
      release?.();
      gate = null;
    },
  };
}
const detail = (page: Page) =>
  page.getByRole("region", { name: "消息详情", exact: true });
const list = (page: Page) =>
  page.getByRole("listbox", { name: "消息序列", exact: true });
test.beforeEach(async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await page.setViewportSize({ width: 1600, height: 1000 });
});
test("空状态、加载反馈、回合切换与地址边界", async ({ page }) => {
  const api = await mock(page);
  await page.goto("/session-observer");
  await expect(page.getByText("先打开一个会话，再进入会话观测")).toBeVisible();
  await expect(list(page)).toHaveCount(0);
  expect(api.requests.length).toBe(0);
  api.hold();
  await page.goto("/session-observer?session_id=42");
  await expect(page.getByLabel("正在加载消息")).toBeVisible();
  api.release();
  await expect(list(page)).toBeVisible();
  await expect(page.getByTestId("session-observer-title")).toHaveText("排查登录失败#42");
  // 全部回合时没有「上一个 / 下一个」可走；选了回合后按 Session 的回合数封顶。
  await expect(page.getByRole("button", { name: "下一个回合", exact: true })).toBeDisabled();
  await page.getByLabel("回合", { exact: true }).selectOption("1");
  await expect(page).toHaveURL(/session_id=42&turn=1/);
  await expect(page.getByRole("button", { name: "上一个回合", exact: true })).toBeDisabled();
  await page.getByRole("button", { name: "下一个回合", exact: true }).click();
  await expect(page).toHaveURL(/turn=2/);
  await expect(page.getByRole("button", { name: "下一个回合", exact: true })).toBeDisabled();
  await page.goto("/session-observer?session_id=oops&turn=1");
  await expect(page.getByRole("alert")).toContainText("查询地址无效");
  await page.goto("/session-observer?turn=1");
  await expect(page.getByRole("alert")).toContainText("要同时给出 Session ID");
});
test("筛选、调用关联与范围内定位", async ({ page }) => {
  await mock(page);
  await page.goto("/session-observer?session_id=42&turn=1");
  // 运行节点插在消息行之间：开始在最前，结局与用量挂在最后一次迁移上（要滚到列表末尾才渲染）。
  const nodes = page.getByTestId("observer-run-node");
  await expect(nodes.first()).toContainText("运行开始");
  await list(page).evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await expect(nodes.last()).toContainText("运行完成· 运行了 1 分 0 秒· 正常结束· 整个运行 1,250 tokens");
  await expect(page.getByRole("option", { name: "#101 用户输入", exact: true })).toHaveCount(0);
  await page.getByLabel("按角色筛选").selectOption("assistant");
  // 筛选出的子集里行不再相邻，不插节点。
  await expect(nodes).toHaveCount(0);
  await page.getByLabel("搜索已加载消息").fill("read_file");
  await page.getByRole("option", { name: "#2 模型回复 · read_file", exact: true }).click();
  await detail(page)
    .getByRole("button", { name: "关联调用", exact: true })
    .click();
  await detail(page)
    .getByRole("button", { name: "查看结果 #3", exact: true })
    .click();
  await expect(detail(page).getByRole("heading")).toContainText("#3");
  await page.getByRole("button", { name: "返回筛选结果", exact: true }).click();
  await expect(page.getByLabel("搜索已加载消息")).toHaveValue("read_file");
  await expect(page.getByLabel("按角色筛选")).toHaveValue("assistant");
  await expect(detail(page).getByRole("heading")).toContainText("#2");
  await page.getByLabel("搜索已加载消息").fill("");
  await page.getByLabel("按纳入范围筛选").selectOption("excluded");
  await expect(
    page.getByRole("option", { name: "#4 模型回复", exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("observer-row-4")).toContainText("没进上下文 · 未采纳");
  // 行上只标例外：正常完成、进了上下文的工具结果不带这两个标签。
  await page.getByLabel("按纳入范围筛选").selectOption("all");
  await page.getByLabel("按角色筛选").selectOption("tool");
  await expect(page.getByTestId("observer-row-3")).toBeVisible();
  await expect(page.getByTestId("observer-row-3")).not.toContainText("进了上下文");
  await expect(page.getByTestId("observer-row-3")).not.toContainText("已完成");
  await page.getByLabel("按角色筛选").selectOption("assistant");
  await page.getByLabel("按纳入范围筛选").selectOption("excluded");
  await page.getByRole("option", { name: "#4 模型回复", exact: true }).click();
  await page.getByRole("button", { name: "在全部记录中定位", exact: true }).click();
  await expect(detail(page).getByRole("heading")).toContainText("#4");
  await expect(page.getByRole("button", { name: "返回筛选结果" })).toBeVisible();
  // 按工具筛选：发起行与结果行都留下，角色叠加后只剩结果。
  await page.getByRole("button", { name: "返回筛选结果", exact: true }).click();
  await page.getByLabel("按纳入范围筛选").selectOption("all");
  await page.getByLabel("按角色筛选").selectOption("all");
  await page.getByLabel("按工具筛选").selectOption("read_file");
  await expect(page.getByRole("option", { name: "#2 模型回复 · read_file", exact: true })).toBeVisible();
  await expect(page.getByRole("option", { name: "#3 工具结果 · read_file", exact: true })).toBeVisible();
  await page.getByLabel("按角色筛选").selectOption("tool");
  await expect(page.getByRole("option", { name: "#2 模型回复 · read_file", exact: true })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "#3 工具结果 · read_file", exact: true })).toBeVisible();
});
test("刷新保留列表与正文位置，失败保留旧结果，新范围不混入旧结果", async ({
  page,
}) => {
  const api = await mock(page);
  await page.goto("/session-observer?session_id=42&turn=1");
  await page.getByRole("option", { name: "#3 工具结果 · read_file", exact: true }).click();
  const editor = detail(page).locator(".cm-scroller");
  // 等编辑器完成首次测量再滚：之前它按估算行高排版，测量后会修正滚动锚点，提前写的位置会被挪走。
  const scrolled = await editor.evaluate(async (node) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    node.scrollTop = 400;
    return node.scrollTop;
  });
  await list(page).evaluate((node) => {
    node.scrollTop = 500;
  });
  const top = await list(page).evaluate((node) => node.scrollTop);
  api.append();
  api.hold();
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(detail(page).getByRole("heading")).toContainText("#3");
  await expect(
    page.getByRole("button", { name: "正在读取", exact: true }),
  ).toBeDisabled();
  api.release();
  await expect(
    page.getByRole("button", { name: "新增 1 条 · 查看最新" }),
  ).toBeVisible();
  expect(
    Math.abs((await list(page).evaluate((node) => node.scrollTop)) - top),
  ).toBeLessThan(3);
  expect(Math.abs((await editor.evaluate((node) => node.scrollTop)) - scrolled)).toBeLessThan(3);
  api.fail(true);
  await page.getByRole("button", { name: "刷新", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText(
    "刷新失败，当前为上次读取结果",
  );
  await expect(detail(page).getByRole("heading")).toContainText("#3");
  api.fail(false);
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "新增 1 条 · 查看最新" }).click();
  await expect(detail(page).getByRole("heading")).toContainText("#100");
  api.fail(true);
  await page.getByLabel("回合", { exact: true }).selectOption("2");
  await expect(page.getByRole("alert")).toContainText("读取失败");
  await expect(detail(page)).toHaveCount(0);
});
// 目的：正文查看器重建（切页签再切回、开关自动换行）后回到同一行；潜在缺陷：按像素恢复，测量后锚点修正，
// 每重建一次位置就漂一次（400 → 312 → 243）。
test("正文查看器重建后回到同一行", async ({ page }) => {
  await mock(page);
  await page.goto("/session-observer?session_id=42&turn=1");
  await page.getByRole("option", { name: "#3 工具结果 · read_file", exact: true }).click();
  const editor = detail(page).locator(".cm-scroller");
  const topLine = () => editor.evaluate((node) => {
    const top = node.getBoundingClientRect().top;
    return [...node.querySelectorAll(".cm-line")].find((line) => line.getBoundingClientRect().bottom > top + 1)?.textContent ?? "";
  });
  const scrolled = await editor.evaluate(async (node) => {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    node.scrollTop = 400;
    return node.scrollTop;
  });
  const line = await topLine();
  expect(line).toMatch(/^line \d+/);
  for (let round = 0; round < 3; round++) {
    await detail(page).getByRole("button", { name: "JSON", exact: true }).click();
    await detail(page).getByRole("button", { name: "内容", exact: true }).click();
    await expect.poll(() => editor.evaluate((node) => node.scrollTop)).toBeCloseTo(scrolled, 0);
  }
  await detail(page).getByRole("button", { name: "自动换行" }).click();
  await expect.poll(topLine).toBe(line);
  await detail(page).getByRole("button", { name: "自动换行" }).click();
  await expect.poll(topLine).toBe(line);
});

test("详情用量、JSON、查找与键盘浏览，窄窗口返回保位", async ({ page }) => {
  await mock(page);
  await page.goto("/session-observer?session_id=42&turn=1");
  await list(page).focus();
  await list(page).press("ArrowDown");
  await list(page).press("ArrowDown");
  await expect(detail(page).getByRole("heading")).toContainText("#2");
  // 行上的命中率与用量弹层同一种算法：命中 ÷ 输入总量。
  await expect(page.getByTestId("observer-row-2")).toContainText("缓存 75%");
  await detail(page).getByRole("button", { name: "用量", exact: true }).click();
  const metric = (label: string) => detail(page).locator("dt").filter({ hasText: label }).locator("xpath=following-sibling::dd[1]");
  await expect(metric("输入 tokens")).toHaveText("1,200");
  await expect(metric("缓存命中 tokens")).toHaveText("900");
  await expect(metric("缓存写入 tokens")).toHaveText("200");
  await expect(metric("推理 tokens")).toHaveText("30");
  await detail(page).getByRole("button", { name: "JSON", exact: true }).click();
  await expect(detail(page).locator(".cm-content")).toHaveAttribute(
    "contenteditable",
    "false",
  );
  await expect(detail(page).locator(".cm-content")).toContainText(
    '"tool_calls"',
  );
  await detail(page).locator(".cm-content").focus();
  const keys = await appKeys(page);
  await page.keyboard.press(keys.shortcut("findInText"));
  // 查找用应用的查找条（与文件浏览器、终端同一个），不是 CodeMirror 自带的搜索面板。
  const find = detail(page).getByRole("search");
  await expect(find).toBeVisible();
  await expect(detail(page).locator(".cm-search")).toHaveCount(0);
  await find.getByLabel("在消息中查找").fill("tool_calls");
  await expect(find).toContainText("1/1");
  await expect(detail(page).locator(".cm-findMatch-current")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(find).toBeHidden();
  await expect(detail(page).locator(".cm-findMatch-current")).toHaveCount(0);
  await detail(page).locator(".cm-content").focus();
  await page.keyboard.press(keys.shortcut("goToLine"));
  await expect(detail(page).locator(".cm-goto-line")).toBeVisible();
  await page.keyboard.press("Escape");
  const handle = page.getByRole("separator", { name: "调整消息列表宽度" });
  await handle.focus();
  const before = Number(await handle.getAttribute("aria-valuenow"));
  await page.keyboard.press("ArrowRight");
  expect(Number(await handle.getAttribute("aria-valuenow"))).toBe(before + 24);
  // 窄窗口（≤1024px）侧栏隐藏，整个宽度都给主区；860 让结果区落在 900 以下的窄布局。
  await page.setViewportSize({ width: 860, height: 800 });
  await page.getByRole("option", { name: "#2 模型回复 · read_file", exact: true }).click();
  await expect(detail(page)).toBeVisible();
  await expect(list(page)).toBeHidden();
  await detail(page)
    .getByRole("button", { name: "返回列表", exact: true })
    .click();
  await expect(
    page.getByRole("option", { name: "#2 模型回复 · read_file", exact: true }),
  ).toBeVisible();
  await expect(list(page)).toBeFocused();
});
for (const theme of ["light", "dark"] as const) {
  test(`${theme} 桌面与窄窗口布局`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(
      (value) => localStorage.setItem("cosir:theme", JSON.stringify({ state: { preference: value }, version: 0 })),
      theme,
    );
    await mock(page);
    await page.goto("/session-observer?session_id=42&turn=1");
    await page.getByRole("option", { name: "#3 工具结果 · read_file", exact: true }).click();
    await expect(detail(page).locator(".cm-content")).toContainText(
      "只读原始内容",
    );
    await expect(page.locator(".backend-startup-screen")).toHaveCount(0);
    await page.screenshot({
      path: `/private/tmp/cosir-observer-${theme}-desktop.png`,
    });
    // 窄窗口（≤1024px）侧栏隐藏，整个宽度都给主区；860 让结果区落在 900 以下的窄布局。
    await page.setViewportSize({ width: 860, height: 800 });
    await expect(
      detail(page).getByRole("button", { name: "返回列表", exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: `/private/tmp/cosir-observer-${theme}-narrow.png`,
    });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);
    expect(errors).toEqual([]);
  });
}


test("推理原文在独立观测页可查看与复制", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await mock(page);
  await page.goto("/session-observer?session_id=42&turn=1");
  await page.getByRole("option", { name: "#2 模型回复 · read_file", exact: true }).click();
  await detail(page).getByRole("button", { name: "思考内容", exact: true }).click();
  await expect(detail(page).locator(".cm-content")).toContainText("仅在观测中展示的推理原文");
  await detail(page).getByRole("button", { name: "复制思考内容", exact: true }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("仅在观测中展示的推理原文");
});
