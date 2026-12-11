import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { TransportContextUsage } from "../../lib/assistant/contract";
import { appKeys } from "./app-keys";
import { API_ORIGIN as origin } from "./e2e-env";
import { completedState } from "./transport-fixtures";

/**
 * 侧栏「上下文」卡：用量唯一的展示处。后端每个模型步推一帧 `contextUsage` 增量，卡片在 Run 进行中就跟着动；
 * 侧栏没显示着、占用又接近上限时，页头按钮提醒。
 */

const SESSION_ID = 63;
const WINDOW = 100_000;

const card = (page: Page) => page.getByRole("region", { name: "上下文" });
const header = (page: Page) => card(page).getByRole("button", { name: "上下文", exact: true });
const asideButton = (page: Page) => page.getByRole("button", { name: /^会话侧栏/ });

const measured = (input: number, output: number, hit: number | null = null, windowTotal: number | null = WINDOW): TransportContextUsage => ({
  usage: { input_tokens: input, output_tokens: output, total_tokens: input + output, cache_hit_tokens: hit, cache_write_tokens: null, cache_miss_tokens: hit === null ? null : input - hit, reasoning_tokens: null },
  windowTotal,
});

/** 一个模型步提交。 */
const commitStep = (request: APIRequestContext, contextUsage: TransportContextUsage) =>
  request.post(`${origin}/__test__/context-usage`, { data: { sessionId: SESSION_ID, contextUsage } });

async function open(page: Page, request: APIRequestContext, contextUsage: TransportContextUsage | null) {
  const state = completedState(1, { id: "user-1", parts: [{ type: "text", text: "整理一下" }] }, [{ type: "text", text: "在做", status: "running" }]);
  state.messages[1].outcome = null;
  state.activity = { ...state.activity!, status: "running", endReason: null };
  // hold：模拟后端不在首次订阅时自行跑完这个 Run。
  await request.post(`${origin}/__test__/seed-state`, { data: { sessionId: SESSION_ID, state: { ...state, contextUsage }, hold: true } });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByText("在做", { exact: true })).toBeVisible();
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "上下文" } });
  await page.setViewportSize({ width: 1600, height: 900 });
});

/** 逐帧记下内容列（回复与输入框）的左边与宽度，从发送之前录到读取为止；只记变化的帧。 */
async function recordColumn(page: Page): Promise<() => Promise<{ sent: boolean; aside: string | null; composer: number[]; reply: number[] | null }[]>> {
  await page.evaluate(() => {
    const frames: unknown[] = [];
    Object.assign(window, { columnFrames: frames });
    const span = (element: Element | null | undefined) => {
      const box = element?.getBoundingClientRect();
      return box ? [Math.round(box.x), Math.round(box.width)] : null;
    };
    let last = "";
    const tick = () => {
      const frame = {
        sent: document.querySelector('[data-role="user"]') !== null,
        aside: document.querySelector("[data-conversation-aside]")?.getAttribute("data-conversation-aside") ?? null,
        composer: span(document.querySelector('[aria-label="消息输入"]')?.closest("form")),
        reply: span(document.querySelector('[data-role="assistant"] [data-slot="turn"]')),
      };
      const key = JSON.stringify(frame);
      if (key !== last) frames.push(frame);
      last = key;
      requestAnimationFrame(tick);
    };
    tick();
  });
  return () => page.evaluate(() => (window as unknown as { columnFrames: never[] }).columnFrames);
}

// 目的：读回复时文字不被推走；潜在缺陷：侧栏等第一步的用量到了才插进来，内容列左移、重新折行。
for (const width of [1600, 1300]) {
  test(`新会话 ${width}：侧栏与第一条消息同一帧出现，到第一步完成内容列不动`, async ({ page, request }) => {
    const sessionId = 42;
    await page.setViewportSize({ width, height: 900 });
    await request.post(`${origin}/__test__/reset`);
    await page.goto("/");
    await page.getByRole("button", { name: "选择工作区" }).click();
    await page.getByRole("option", { name: /demo/ }).click();
    await expect(page.getByRole("heading", { name: /想做什么/ })).toBeVisible();
    // 新会话页没有对话，也就没有侧栏可开关。
    await expect(asideButton(page)).toHaveCount(0);

    await page.getByLabel("消息输入").fill("整理一下");
    const frames = await recordColumn(page);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.locator('[data-role="assistant"]')).toBeVisible();
    await expect(card(page)).toContainText("—");
    await expect(asideButton(page)).toBeVisible();
    await page.screenshot({ path: test.info().outputPath("context-waiting.png") });
    await request.post(`${origin}/__test__/context-usage`, { data: { sessionId, contextUsage: measured(30_000, 10_000) } });
    await expect(card(page)).toContainText("40%");

    const sent = (await frames()).filter((frame) => frame.sent);
    expect(sent[0].aside).toBe("docked");
    expect(new Set(sent.map((frame) => JSON.stringify(frame.composer))).size).toBe(1);
    expect(new Set(sent.flatMap((frame) => frame.reply ? [JSON.stringify(frame.reply)] : [])).size).toBe(1);
  });
}

test("默认折叠成一行，第一步提交前是占位，Run 进行中每步都更新", async ({ page, request }) => {
  await open(page, request, null);
  await expect(card(page)).toContainText("—");
  await expect(card(page)).not.toContainText("%");

  await commitStep(request, measured(30_000, 10_000));
  await expect(card(page)).toContainText("40%");
  await expect(header(page)).toHaveAttribute("aria-expanded", "false");
  await page.screenshot({ path: test.info().outputPath("context-collapsed.png") });

  // 第二步输出比第一步小：整份换新，不留旧值。
  await commitStep(request, measured(45_000, 1_000, 40_500));
  await expect(card(page)).toContainText("46%");
  await header(page).click();
  await expect(card(page)).toContainText("46k / 100k");
  await expect(card(page)).toContainText("剩余 54k");
  const value = (label: string) => card(page).locator("dt").filter({ hasText: new RegExp(`^${label}$`) }).locator("xpath=following-sibling::dd[1]");
  await expect(value("输入")).toHaveText("45k");
  await expect(value("输出")).toHaveText("1k");
  await expect(value("缓存命中")).toHaveText("90.0%41k");
  await expect(value("缓存写入")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("context-expanded.png") });

  // 展开是全局偏好，刷新后保留，内容来自首帧。
  await page.reload();
  await expect(card(page).getByRole("progressbar", { name: "上下文占用" })).toHaveAttribute("aria-valuetext", "已用 46%，剩余 54k");
});

test("标题行右侧原位替换：平时是占比，悬停或键盘聚焦时换成同一位置的手柄，按住可排序", async ({ page, request }) => {
  const toolCallId = "call-bg";
  await request.post(`${origin}/__test__/seed-background-tasks`, { data: { sessionId: SESSION_ID, foregroundWaits: [], entries: [
    { toolCallId, label: "npm run lint", status: "completed", startedAt: "2026-10-28T08:00:00+00:00", endedAt: "2026-10-28T08:00:05+00:00" },
  ] } });
  await open(page, request, measured(44_000, 10_000));
  const cards = page.locator("[data-aside-card]");
  await expect(cards).toHaveCount(2);
  await expect(cards.first()).toHaveAttribute("data-aside-card", "context");

  const summary = card(page).locator('[data-slot="aside-card-summary"]');
  const handle = card(page).getByRole("button", { name: "拖动排序：上下文" });
  const swapped = async (shown: "summary" | "handle") => {
    await expect(summary).toHaveCSS("visibility", shown === "summary" ? "visible" : "hidden");
    await expect(handle).toHaveCSS("opacity", shown === "handle" ? "1" : "0");
  };
  await page.mouse.move(0, 0);
  await swapped("summary");
  const before = (await summary.boundingBox())!;
  await header(page).hover();
  await swapped("handle");
  await page.screenshot({ path: test.info().outputPath("context-hover.png") });
  // 同一个位置：手柄落在摘要的右端，行高与摘要占位都不变。
  const grip = (await handle.locator("svg").boundingBox())!;
  const edge = before.x + before.width;
  expect(Math.abs(grip.x + grip.width - edge)).toBeLessThanOrEqual(5);
  expect(await summary.boundingBox()).toEqual(before);

  await page.mouse.move(0, 0);
  await header(page).focus();
  await page.keyboard.press("Tab");
  await expect(handle).toBeFocused();
  await swapped("handle");
  await handle.evaluate((element) => (element as HTMLElement).blur());

  // 用鼠标把「上下文」拖到「后台任务」下面，顺序是全局偏好，刷新后保留。
  const from = (await handle.boundingBox())!;
  const target = (await cards.nth(1).boundingBox())!;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(from.x + from.width / 2, from.y + 20, { steps: 4 });
  await page.mouse.move(from.x + from.width / 2, target.y + target.height, { steps: 8 });
  // 指针已越出卡片：拖动中仍是手柄，不变回占比。
  await swapped("handle");
  await page.screenshot({ path: test.info().outputPath("context-dragging.png") });
  await page.mouse.up();
  await expect(cards.last()).toHaveAttribute("data-aside-card", "context");
  await expect(card(page)).toContainText("54%");
  await page.reload();
  await expect(cards.last()).toHaveAttribute("data-aside-card", "context");
});

test("占用条三档颜色：蓝、黄、红；数字始终是次要色", async ({ page, request }) => {
  await open(page, request, measured(40_000, 0));
  const summary = card(page).locator('[data-slot="aside-card-summary"]');
  const color = await summary.evaluate((element) => getComputedStyle(element).color);
  const fills = new Set<string>();
  for (const [input, level, text] of [[54_000, "normal", "54%"], [77_000, "warning", "77%"], [90_000, "critical", "90%"]] as const) {
    await commitStep(request, measured(input, 0));
    await expect(summary).toContainText(text);
    const bar = summary.locator(`[data-occupancy="${level}"]`);
    await expect(bar).toBeVisible();
    // 换色有过渡：等动画走完再取，否则取到的是半途的颜色。
    fills.add(await bar.locator("span").evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
      return getComputedStyle(element).backgroundColor;
    }));
    expect(await summary.evaluate((element) => getComputedStyle(element.querySelector("span")!).color)).toBe(color);
    await page.screenshot({ path: test.info().outputPath(`context-${level}.png`) });
  }
  expect(fills.size).toBe(3);
});

test("接近上限：侧栏显示时不重复提醒，收起后页头按钮提醒；降下来提醒消失", async ({ page, request }) => {
  await open(page, request, measured(80_000, 10_000));
  await expect(card(page)).toContainText("90%");
  const button = asideButton(page);
  await expect(button.locator("[data-status-dot]")).toHaveCount(0);

  await button.click();
  await expect(card(page)).toHaveCount(0);
  await expect(button.locator('[data-status-dot="attention"]')).toBeVisible();
  await expect(button).toHaveAccessibleName(/上下文接近上限/);

  // 撤回回合后占用回落。
  await commitStep(request, measured(20_000, 1_000));
  await expect(button.locator("[data-status-dot]")).toHaveCount(0);
});

test("窄窗口：卡片不自动盖住对话，点开页头按钮才浮起", async ({ page, request }) => {
  await page.setViewportSize({ width: 900, height: 720 });
  await open(page, request, measured(80_000, 10_000));
  await expect(card(page)).toHaveCount(0);
  await expect(asideButton(page).locator('[data-status-dot="attention"]')).toBeVisible();
  await page.keyboard.press((await appKeys(page)).shortcut("toggleConversationAside"));
  await expect(card(page)).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("context-floating.png") });
});

test("旧响应没记下窗口：只显示已用量，不给占比", async ({ page, request }) => {
  await open(page, request, measured(141_000, 364, null, null));
  await expect(card(page)).toContainText("141k");
  await expect(card(page)).not.toContainText("%");
  await header(page).click();
  await expect(card(page)).toContainText("已用 141k");
  await expect(card(page).getByRole("progressbar")).toHaveCount(0);
});

test("离开会话再回来：新快照到达之前不显示上次留下的占用", async ({ page, request }) => {
  const other = 64;
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: other, title: "另一个会话" } });
  await open(page, request, measured(44_000, 10_000));
  await expect(card(page)).toContainText("54%");
  const tree = page.getByRole("tree", { name: "工作区和会话列表" });
  await tree.getByRole("treeitem", { name: /另一个会话/ }).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${other}$`));
  await expect(card(page)).toContainText("—");

  // 首帧一直不到：此时能显示的只会是过期内容。
  let attached = false;
  await page.route(`**/sessions/${SESSION_ID}/assistant/attach`, () => { attached = true; });
  await tree.getByRole("treeitem", { name: /^上下文/ }).click();
  await expect.poll(() => attached).toBe(true);
  await expect(asideButton(page)).toHaveCount(0);
  await expect(card(page)).toHaveCount(0);
});
