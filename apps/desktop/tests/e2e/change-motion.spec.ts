import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { TransportContextUsage } from "../../lib/assistant/contract";
import { API_ORIGIN as origin } from "./e2e-env";
import { completedState } from "./transport-fixtures";

/**
 * 内容变化的动效：标题改写、打开会话、上下文占用。共同规则是「同一个对象变了才播，换了对象或重新挂载不播」，
 * 所以每种都同时验该播与不该播的情形。动画是否播过看 `animationstart` 事件，不看某一刻的样式。
 */

const A = 63;
const B = 64;
const WINDOW = 100_000;

type Started = { name: string; where: "header" | "sidebar" | "content" | "aside" | "other" };
type MotionWindow = Window & { motion: Started[]; motionFrames: unknown[]; stopFrames?: () => void };

const header = (page: Page) => page.getByRole("navigation", { name: "当前位置" }).locator('[aria-current="page"]');
const tree = (page: Page) => page.getByRole("tree", { name: "工作区和会话列表" });
const row = (page: Page, name: string) => tree(page).getByRole("treeitem", { name, exact: true });
const sidebarTitle = (page: Page, name: string) => row(page, name).locator(".workspace-tree-title");
const card = (page: Page) => page.getByRole("region", { name: "上下文" });
const summary = (page: Page) => card(page).locator('[data-slot="aside-card-summary"]');
const skeleton = (page: Page) => page.getByTestId("session-thread-skeleton");

const seedSession = (request: APIRequestContext, sessionId: number, title: string) =>
  request.post(`${origin}/__test__/seed-session`, { data: { sessionId, title } });
const measured = (used: number, windowTotal: number | null = WINDOW): TransportContextUsage => ({
  usage: { input_tokens: used, output_tokens: 0, total_tokens: used, cache_hit_tokens: null, cache_write_tokens: null, cache_miss_tokens: null, reasoning_tokens: null },
  windowTotal,
});
const commitStep = (request: APIRequestContext, contextUsage: TransportContextUsage) =>
  request.post(`${origin}/__test__/context-usage`, { data: { sessionId: A, contextUsage } });
const seedConversation = (request: APIRequestContext, sessionId: number, reply: string, contextUsage: TransportContextUsage | null = null) =>
  request.post(`${origin}/__test__/seed-state`, { data: { sessionId, state: { ...completedState(1, { id: `user-${sessionId}`, parts: [{ type: "text", text: "整理一下" }] }, [{ type: "text", text: reply }]), contextUsage } } });

const started = (page: Page, where: Started["where"], name = "content-fade-in") =>
  page.evaluate(([place, animation]) => (window as unknown as MotionWindow).motion.filter((item) => item.where === place && item.name === animation).length, [where, name]);

/** 从现在起每帧取一次样，只记变化；返回的函数停止并取回。 */
async function recordFrames<T>(page: Page, sample: () => T): Promise<() => Promise<T[]>> {
  await page.evaluate((source) => {
    const target = window as unknown as MotionWindow;
    const take = new Function(`return (${source})()`) as () => unknown;
    target.motionFrames = [];
    let last = "";
    let running = true;
    target.stopFrames = () => { running = false; };
    const tick = () => {
      if (!running) return;
      const frame = take();
      const key = JSON.stringify(frame);
      if (key !== last) target.motionFrames.push(frame);
      last = key;
      requestAnimationFrame(tick);
    };
    tick();
  }, sample.toString());
  return () => page.evaluate(() => {
    const target = window as unknown as MotionWindow;
    target.stopFrames?.();
    return target.motionFrames as never[];
  });
}

const skeletonShown = () => {
  const element = document.querySelector('[data-testid="session-thread-skeleton"]');
  return element === null ? "gone" : getComputedStyle(element).visibility;
};

test.beforeEach(async ({ page, request }) => {
  await request.post(`${origin}/__test__/reset`);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.addInitScript(() => {
    const target = window as unknown as MotionWindow;
    target.motion = [];
    document.addEventListener("animationstart", (event) => {
      const element = event.target as Element;
      const where = element.closest('[aria-label="当前位置"]') ? "header"
        : element.closest(".workspace-tree-title") ? "sidebar"
          : element.closest("[data-aside-card]") ? "aside"
            : element.matches('[data-slot="opened-content"]') ? "content" : "other";
      target.motion.push({ name: event.animationName, where });
    }, true);
  });
});

test.describe("标题", () => {
  test("生成与再次改写时页头和侧栏一起逐字显现；切会话、刷新不播", async ({ page, request }) => {
    await seedSession(request, B, "另一个会话");
    await seedSession(request, A, "");
    await page.goto(`/sessions/${A}`);
    await expect(header(page)).toHaveText("新会话");
    expect([await started(page, "header"), await started(page, "sidebar")]).toEqual([0, 0]);

    const title = "修复终端权限";
    await seedSession(request, A, title);
    await expect(header(page)).toHaveText(title);
    await expect(sidebarTitle(page, title)).toHaveText(title);
    await expect.poll(() => started(page, "header")).toBe(title.length);
    await expect.poll(() => started(page, "sidebar")).toBe(title.length);
    // 逐字：每个字比前一个晚开始。
    const delays = await header(page).evaluate((element) => [...element.children].map((child) => Number.parseFloat(getComputedStyle(child).animationDelay)));
    expect(delays).toEqual([...delays].sort((left, right) => left - right));
    expect(new Set(delays).size).toBe(title.length);

    const renamed = "核对权限与日志";
    await seedSession(request, A, renamed);
    await expect(header(page)).toHaveText(renamed);
    await expect.poll(() => started(page, "header")).toBe(title.length + renamed.length);

    const before = [await started(page, "header"), await started(page, "sidebar")];
    await row(page, "另一个会话").click();
    await expect(header(page)).toHaveText("另一个会话");
    await row(page, renamed).click();
    await expect(header(page)).toHaveText(renamed);
    expect([await started(page, "header"), await started(page, "sidebar")]).toEqual(before);

    await page.reload();
    await expect(header(page)).toHaveText(renamed);
    await expect(sidebarTitle(page, renamed)).toBeVisible();
    expect([await started(page, "header"), await started(page, "sidebar")]).toEqual([0, 0]);
  });

  // 潜在缺陷：会话还没读到时写成「新会话」，真标题一到被当成改名播一遍。
  test("直接打开会话：目录没到之前页头留空，不冒充新会话", async ({ page, request }) => {
    await seedSession(request, A, "已有标题");
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route((url) => url.pathname === "/workspaces" || url.pathname === `/sessions/${A}` && url.origin === origin, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(`/sessions/${A}`);
    await expect(skeleton(page)).toBeVisible();
    await expect(page.getByRole("navigation", { name: "当前位置" })).toHaveText("");
    release();
    await expect(header(page)).toHaveText("已有标题");
    expect(await started(page, "header")).toBe(0);
  });

  test("减少动态效果：直接换，不播", async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await seedSession(request, A, "");
    await page.goto(`/sessions/${A}`);
    await expect(header(page)).toHaveText("新会话");
    await seedSession(request, A, "修复终端权限");
    await expect(header(page)).toHaveText("修复终端权限");
    expect(await started(page, "header")).toBe(0);
  });
});

test.describe("打开会话", () => {
  test.beforeEach(async ({ request }) => {
    await seedSession(request, A, "会话甲");
    await seedSession(request, B, "会话乙");
    await seedConversation(request, A, "甲的回复");
    await seedConversation(request, B, "乙的回复");
  });

  test("首帧来得快：骨架始终不可见，内容淡入一次；断线重连不重播", async ({ page, request }) => {
    await page.goto(`/sessions/${A}`);
    await expect(page.getByText("甲的回复", { exact: true })).toBeVisible();
    await expect.poll(() => started(page, "content")).toBe(1);
    const frames = await recordFrames(page, skeletonShown);
    await row(page, "会话乙").click();
    await expect(page.getByText("乙的回复", { exact: true })).toBeVisible();
    expect(await frames()).not.toContain("visible");
    await expect.poll(() => started(page, "content")).toBe(2);

    await request.post(`${origin}/__test__/drop-subscriptions`);
    await seedConversation(request, B, "重连后的回复");
    await expect(page.getByText("重连后的回复", { exact: true })).toBeVisible();
    expect(await started(page, "content")).toBe(2);
  });

  // 潜在缺陷：解析会话与等首帧是两个骨架，各自重新计延迟时前一个消失、后一个再等 150ms，骨架闪断。
  test("两段都慢：骨架等够才出现，出现后一直到内容就绪，中间不消失", async ({ page }) => {
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await page.route((url) => url.origin === origin && (url.pathname === "/workspaces" || url.pathname === `/sessions/${A}`), async (route) => {
      await later(500);
      await route.continue();
    });
    await page.route(`**/sessions/${A}/assistant/attach`, async (route) => {
      await later(500);
      await route.continue();
    });
    await page.addInitScript((source) => {
      const target = window as unknown as MotionWindow;
      const take = new Function(`return (${source})()`) as () => string;
      target.motionFrames = [];
      const tick = () => {
        const frame = document.documentElement ? take() : "gone";
        if (frame !== target.motionFrames.at(-1)) target.motionFrames.push(frame);
        requestAnimationFrame(tick);
      };
      tick();
    }, skeletonShown.toString());
    await page.goto(`/sessions/${A}`);
    await expect(page.getByText("甲的回复", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as MotionWindow).motionFrames)).toEqual(["gone", "hidden", "visible", "gone"]);
  });

  test("新会话页就绪与发出第一条消息都不整片淡入", async ({ page, request }) => {
    await request.post(`${origin}/__test__/reset`);
    await page.goto("/");
    await page.getByRole("button", { name: "选择工作区" }).click();
    await page.getByRole("option", { name: /demo/ }).click();
    await page.getByLabel("消息输入").fill("整理一下");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.locator('[data-role="assistant"]')).toBeVisible();
    expect(await started(page, "content")).toBe(0);
  });
});

test.describe("上下文占用", () => {
  const percentAndBar = () => {
    const element = document.querySelector('[data-aside-card="context"] [data-slot="aside-card-summary"]');
    const fill = element?.querySelector<HTMLElement>("[data-occupancy] > span");
    return { text: element?.textContent ?? null, width: fill ? Number.parseFloat(fill.style.width) : null };
  };
  type Sample = ReturnType<typeof percentAndBar>;
  const values = (frames: Sample[]) => frames.flatMap((frame) => frame.width === null ? [] : [frame.width]);
  const ascending = (list: number[]) => list.every((value, index) => index === 0 || value >= list[index - 1]);

  async function open(page: Page, request: APIRequestContext, contextUsage: TransportContextUsage | null) {
    await seedSession(request, B, "会话乙");
    await seedSession(request, A, "会话甲");
    await seedConversation(request, A, "甲的回复", contextUsage);
    await seedConversation(request, B, "乙的回复", measured(70_000));
    await page.goto(`/sessions/${A}`);
    await expect(page.getByText("甲的回复", { exact: true })).toBeVisible();
  }

  test("首个数值从 0 滚起；每步接着滚，数字与条每一帧一致；撤回后往下滚", async ({ page, request }) => {
    await open(page, request, null);
    await expect(summary(page)).toHaveText("—");

    let frames = await recordFrames(page, percentAndBar);
    await commitStep(request, measured(40_000));
    await expect(summary(page)).toHaveText("40%");
    await page.waitForTimeout(150);
    let rolled = await frames();
    expect(values(rolled)[0]).toBeLessThan(10);
    expect(values(rolled).length).toBeGreaterThan(5);
    expect(ascending(values(rolled))).toBe(true);
    for (const frame of rolled.filter((item) => item.width !== null && item.width >= 1)) expect(frame.text).toBe(`${Math.round(frame.width!)}%`);
    expect(values(rolled).at(-1)).toBe(40);
    expect(await started(page, "aside")).toBe(1);

    // 滚动途中又来一步：从当前值接着走，不回头、不跳。
    frames = await recordFrames(page, percentAndBar);
    await commitStep(request, measured(60_000));
    await page.waitForTimeout(120);
    await commitStep(request, measured(90_000));
    await expect(summary(page).locator('[data-occupancy="critical"]')).toBeVisible();
    await expect(summary(page)).toHaveText("90%");
    await page.waitForTimeout(150);
    rolled = await frames();
    expect(values(rolled)[0]).toBe(40);
    expect(ascending(values(rolled))).toBe(true);
    expect(values(rolled).at(-1)).toBe(90);

    frames = await recordFrames(page, percentAndBar);
    await commitStep(request, measured(20_000));
    await expect(summary(page)).toHaveText("20%");
    await page.waitForTimeout(150);
    expect(ascending(values(await frames()).reverse())).toBe(true);
    expect(await started(page, "aside")).toBe(1);
  });

  // 潜在缺陷：切会话从 0 或从上一个会话的数值滚过去，看起来像用量突然涨跌。
  test("切会话直接显示那个会话的数值，不滚", async ({ page, request }) => {
    await open(page, request, measured(40_000));
    await expect(summary(page)).toHaveText("40%");
    const frames = await recordFrames(page, percentAndBar);
    await row(page, "会话乙").click();
    await expect(summary(page)).toHaveText("70%");
    await page.waitForTimeout(500);
    expect([...new Set(values(await frames()))]).toEqual([40, 70]);
    expect(await started(page, "aside")).toBe(0);
  });

  test("展开收起有高度过渡，刷新后已展开的不重播；读屏只拿到终值", async ({ page, request }) => {
    await open(page, request, measured(40_000));
    const toggle = card(page).getByRole("button", { name: "上下文", exact: true });
    await toggle.click();
    await expect.poll(() => started(page, "aside", "collapsible-down")).toBe(1);
    const bar = card(page).getByRole("progressbar", { name: "上下文占用" });
    await expect(bar).toHaveAttribute("aria-valuenow", "40");

    const spoken = await recordFrames(page, () => document.querySelector('[data-aside-card="context"] [role="progressbar"]')?.getAttribute("aria-valuetext") ?? null);
    await commitStep(request, measured(46_000));
    await expect(card(page)).toContainText("46k / 100k");
    expect(await spoken()).toEqual(["已用 40%，剩余 60k", "已用 46%，剩余 54k"]);

    await page.reload();
    await expect(bar).toBeVisible();
    await page.waitForTimeout(300);
    expect(await started(page, "aside", "collapsible-down")).toBe(0);
    await toggle.click();
    await expect(bar).toHaveCount(0);
    expect(await started(page, "aside", "collapsible-up")).toBe(1);
  });

  test("减少动态效果：数值、展开都直接到位", async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await open(page, request, measured(40_000));
    const frames = await recordFrames(page, percentAndBar);
    await commitStep(request, measured(80_000));
    await expect(summary(page)).toHaveText("80%");
    expect(values(await frames())).toEqual([40, 80]);
    await card(page).getByRole("button", { name: "上下文", exact: true }).click();
    await expect(card(page).getByRole("progressbar")).toBeVisible();
    expect(await started(page, "aside", "collapsible-down")).toBe(0);
  });
});
