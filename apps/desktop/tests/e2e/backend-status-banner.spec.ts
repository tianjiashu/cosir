import { expect, test, type Locator, type Page } from "@playwright/test";

import { DOCK_KEYS, dockContent, dockMaximize, dockPanel, MAIN_SESSION, openDockBoard, openDockFiles, seedDockFixture } from "./dock-fixtures";
import { pushBackendStatus } from "./fake-desktop-host";

/**
 * 后端状态横幅（`BackendStatusBanner`）是主表面的布局行，不是浮层：后端未就绪时它占一行高度、不盖任何控件，
 * 恢复入口始终可点。潜在缺陷：横幅变回整幅浮层，压住各栏标题栏之下的第一排控件（侧栏导航、会话侧栏卡头、
 * 停靠区工具栏、看板分组头、配置导航），窄屏抽屉里的入口也点不到。挂载规则在 `app-layout.tsx`。
 */
const FAILED = { state: "failed", message: "本地 Agent 后端启动失败" } as const;
const WIDE = { width: 1600, height: 900 };
const NARROW = { width: 900, height: 700 };

const banner = (page: Page) => page.locator('[data-slot="backend-status-banner"]');
const restart = (page: Page) => page.getByRole("button", { name: "重启后端" });
const settle = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** 可点性检查：只做 Playwright 的可点性判断（能收到指针事件），不真的点。 */
async function reachable(label: string, target: Locator) {
  await target.first().click({ trial: true, timeout: 3_000 }).catch((error: unknown) => {
    const intercepts = String(error).split("\n").find((row) => row.includes("intercepts pointer events"))?.trim();
    throw new Error(`${label} 点不到${intercepts ? `（${intercepts}）` : ""}`, { cause: error });
  });
}

async function openSession(page: Page) {
  await page.goto(`/sessions/${MAIN_SESSION}`);
  await expect(page.getByLabel("消息输入")).toBeVisible();
}

/** 横幅挂在主区页头之下（不是浮在根容器上），重启入口可点。 */
async function inMainBelowHeader(page: Page) {
  expect(await banner(page).evaluate((element) => element.closest("main") !== null)).toBe(true);
  await reachable("重启后端", restart(page));
}

/**
 * 盘点横幅盖住了哪些可操作控件：与横幅矩形相交、且命中结果落在横幅上的控件。在页面里执行，不引用模块里的名字。
 * 横幅是布局行时它的矩形内只有它自己，结果恒为空；它一旦变回浮层，被压住的控件会在这里现形。
 */
function controlsCoveredByBanner() {
  const element = document.querySelector<HTMLElement>('[data-slot="backend-status-banner"]');
  if (!element) return { banner: null, covered: [] as { 控件: string; 被盖: string }[] };
  const box = element.getBoundingClientRect();
  const selector = 'a[href], button, [role="tab"], [role="treeitem"], [role="menuitem"], input, select, textarea, summary, [role="button"], [role="switch"], [role="checkbox"], [role="radio"]';
  const covered: { 控件: string; 被盖: string }[] = [];
  for (const control of document.querySelectorAll(selector)) {
    if (element.contains(control)) continue;
    const style = getComputedStyle(control);
    if (style.visibility === "hidden" || style.display === "none" || style.pointerEvents === "none") continue;
    const rect = control.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (rect.bottom <= box.top || rect.top >= box.bottom || rect.right <= box.left || rect.left >= box.right) continue;
    let total = 0;
    let hit = 0;
    for (let x = rect.left + 2; x < rect.right; x += 5) {
      for (let y = rect.top + 2; y < rect.bottom; y += 5) {
        total += 1;
        if (element.contains(document.elementFromPoint(x, y))) hit += 1;
      }
    }
    if (!hit) continue;
    const name = (control.getAttribute("aria-label") ?? control.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 26);
    covered.push({ 控件: name, 被盖: hit === total ? "整块" : `${hit}/${total}` });
  }
  return {
    banner: { position: getComputedStyle(element).position, zIndex: getComputedStyle(element).zIndex },
    covered,
  };
}

type Scenario = {
  name: string;
  viewport: { width: number; height: number };
  prepare: (page: Page) => Promise<void>;
  /** 横幅出现后的断言。 */
  withBanner: (page: Page) => Promise<void>;
};

const openSessionThen = (next: (page: Page) => Promise<void>) => async (page: Page) => {
  await openSession(page);
  await next(page);
};

const scenarios: Scenario[] = [
  // 夹具给主会话种了后台任务：会话侧栏有卡片，卡头（含「全部停止」）就在横幅那一行。
  { name: "宽屏会话页", viewport: WIDE, prepare: openSession, withBanner: inMainBelowHeader },
  {
    name: "宽屏停靠区文件",
    viewport: WIDE,
    prepare: openSessionThen(async (page) => {
      await openDockFiles(page);
      await expect(dockContent(page, DOCK_KEYS.files).getByRole("tree")).toBeVisible();
    }),
    withBanner: inMainBelowHeader,
  },
  {
    name: "宽屏停靠区看板",
    viewport: WIDE,
    prepare: openSessionThen(async (page) => {
      await openDockBoard(page);
      await expect(dockContent(page, DOCK_KEYS.board)).toBeVisible();
    }),
    withBanner: inMainBelowHeader,
  },
  {
    // 铺满时主区隐藏，横幅跟着可见的主表面挂到停靠区头部之下。
    name: "宽屏停靠区铺满",
    viewport: WIDE,
    prepare: openSessionThen(async (page) => {
      await openDockBoard(page);
      await dockMaximize(page).click();
      await expect(dockPanel(page)).toBeVisible();
    }),
    withBanner: async (page) => {
      expect(await banner(page).evaluate((element) => element.closest("aside")?.getAttribute("aria-label"))).toBe("右侧面板");
      await reachable("停靠区里的重启后端", restart(page));
    },
  },
  {
    name: "宽屏配置页",
    viewport: WIDE,
    prepare: openSessionThen(async (page) => {
      await page.getByRole("button", { name: "系统配置" }).first().click();
      await expect(page).toHaveURL(/configuration/);
    }),
    withBanner: inMainBelowHeader,
  },
  {
    // 抽屉带遮罩盖住主区（横幅在主区里，随之退后）：抽屉里的入口照常可点，收起抽屉后重启入口可点。
    name: "窄屏抽屉打开",
    viewport: NARROW,
    prepare: openSessionThen(async (page) => {
      await page.getByRole("button", { name: "切换侧栏" }).click();
      await expect(page.locator('aside[aria-label="侧栏"]')).toBeVisible();
    }),
    withBanner: async (page) => {
      const drawer = page.locator('aside[aria-label="侧栏"]');
      await reachable("抽屉里的新会话", drawer.getByRole("button", { name: "新会话" }));
      await reachable("抽屉里的搜索会话", drawer.getByRole("button", { name: "搜索会话" }));
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
      await inMainBelowHeader(page);
    },
  },
];

for (const { name, viewport, prepare, withBanner } of scenarios) {
  test(`${name}：横幅不盖任何控件，重启入口可点`, async ({ page, request }) => {
    await seedDockFixture(page, request);
    await page.setViewportSize(viewport);
    await prepare(page);
    // 就绪时没有横幅。
    await expect(banner(page)).toHaveCount(0);

    await pushBackendStatus(page, FAILED);
    await expect(restart(page)).toBeVisible();
    await settle(page);

    // 结构不变量：横幅是文档流里的一行（static、不占层级），所以盖不住任何东西；变回浮层时这里列出被压住的控件。
    const facts = await page.evaluate(controlsCoveredByBanner);
    expect(facts).toEqual({ banner: { position: "static", zIndex: "auto" }, covered: [] });
    await withBanner(page);
  });
}

test("横幅占一行：出现时主区从页头之下让出它的高度，后端恢复后复原", async ({ page, request }) => {
  await seedDockFixture(page, request);
  await page.setViewportSize(WIDE);
  await openSession(page);
  // 页头（与横幅）之下的内容容器：对话区与吸在它底部的输入框都在里面。
  const content = page.locator("main > :last-child");
  const composer = page.getByLabel("消息输入");
  const layout = async () => {
    const area = (await content.boundingBox())!;
    return { top: area.y, bottom: area.y + area.height, composerTop: (await composer.boundingBox())!.y };
  };
  expect(await banner(page).count()).toBe(0);
  const before = await layout();

  await pushBackendStatus(page, FAILED);
  await expect(restart(page)).toBeVisible();
  const row = (await banner(page).boundingBox())!;
  // 内容区顶边正好接到横幅下沿（让出一行、与横幅不相交）；底边与输入框不动，打字的位置不跳。
  await expect.poll(async () => (await layout()).top - row.y - row.height).toBeCloseTo(0, 0);
  await expect.poll(async () => (await layout()).bottom).toBeCloseTo(before.bottom, 0);
  await expect.poll(async () => (await layout()).composerTop).toBeCloseTo(before.composerTop, 0);
  await reachable("消息输入", composer);

  await pushBackendStatus(page, { state: "ready" });
  await expect(banner(page)).toHaveCount(0);
  await expect.poll(async () => (await layout()).top).toBeCloseTo(before.top, 0);
});
