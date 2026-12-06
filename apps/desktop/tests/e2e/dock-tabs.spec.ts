import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, pushBrowserState } from "./fake-desktop-host";
import {
  DOCK_KEYS, EMPTY_SESSION, EMPTY_TITLE, MAIN_SESSION, MAIN_TITLE, PROPOSAL_TAB, REVIEWER_LABEL, REVIEWER_SESSION,
  addDockContent, appendReviewerProgress, boardChildHeader, boardList, browserState, browserTab, dockAdd, dockCollapse, dockContent,
  dockMaximize, dockPanel, dockPicker, dockRestore, dockStoreState, dockTab, dockTabNames, dockTabs, dockToggle, markMounted, mountProbe,
  openBoardChild, openDock, openDockBoard, openDockFiles, scrollTo, scrollTopOf, scrollerIn, seedDockFixture, sessionRow,
  type DockFixtureOptions,
} from "./dock-fixtures";
import { openedSubscriptionCount } from "./frontend-logs";
import { seedState } from "./transport-fixtures";
import { transportState } from "../unit/transport-fixtures";
import { appKeys } from "./app-keys";

/**
 * 右侧停靠区的顶层标签（方案 §2 用户路径 1–25）：标签按会话存放、内容常驻挂载按可见性隐藏、网页标签从宿主镜像投影。
 * 「不重挂」用 `data-mount-probe` 标记节点断言（重挂后标记丢失）；滚动位置读同一个滚动容器的 `scrollTop`。
 * 拖宽、窗口变化与铺满后的侧栏开关见 `dock-boundaries.spec.ts`，尺寸测量见 `dock-layout-metrics.spec.ts`。
 */

async function start(page: Page, request: APIRequestContext, options: DockFixtureOptions = {}, sessionId = MAIN_SESSION) {
  await page.setViewportSize({ width: 1440, height: 900 });
  await seedDockFixture(page, request, options);
  await page.goto(`/sessions/${sessionId}`);
  await expect(page.getByRole("main")).toBeVisible();
}

const fileTree = (page: Page) => page.getByRole("tree", { name: "工作区文件目录" });
const boardRow = (page: Page, key: string) => boardList(page).locator(`[data-background-task="${key}"]`);
const reviewerSubscriptions = (page: Page) => openedSubscriptionCount(page, { surface: "background-tasks", sessionId: REVIEWER_SESSION });

test("路径 1、2、8、9：页头开关与快捷键开合；没有标签显示选择页；收起只隐藏，关掉最后一个标签回到选择页", async ({ page, request }) => {
  await start(page, request);
  await expect(dockPanel(page)).toBeHidden();
  await dockToggle(page).click();
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockPicker(page)).toBeVisible();
  // 面板开着时页头不渲染开关，面板自己的收起按钮在同一位置。
  await expect(dockToggle(page)).toHaveCount(0);

  await dockPicker(page).getByRole("button", { name: "文件" }).click();
  await expect(dockTab(page, "文件")).toHaveAttribute("aria-selected", "true");
  await expect(fileTree(page)).toBeVisible();
  await markMounted(dockContent(page, DOCK_KEYS.files), "files");

  await dockCollapse(page).click();
  await expect(dockPanel(page)).toBeHidden();
  await expect(dockToggle(page)).toBeVisible();
  // 收起只隐藏，内容仍挂着。
  await expect(mountProbe(page, "files")).toHaveCount(1);

  const toggleKeys = (await appKeys(page)).shortcut("toggleDock");
  await page.keyboard.press(toggleKeys);
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTab(page, "文件")).toHaveAttribute("aria-selected", "true");
  await expect(mountProbe(page, "files")).toHaveCount(1);
  await page.keyboard.press(toggleKeys);
  await expect(dockPanel(page)).toBeHidden();
  await dockToggle(page).click();

  await dockTab(page, "文件").hover();
  await page.getByRole("button", { name: "关闭 文件", exact: true }).click();
  await expect(dockTabs(page)).toHaveCount(0);
  await expect(dockPicker(page)).toBeVisible();
  await expect(dockPanel(page)).toBeVisible();
});

test("路径 3、26：+ 菜单两组三项、不含终端；已开的项再选只激活", async ({ page, request }) => {
  await start(page, request);
  await openDock(page);
  await expect(dockPicker(page).getByRole("button")).toHaveText([/浏览器/, /文件/, /后台任务/]);
  await addDockContent(page, "文件");

  await dockAdd(page).click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText([/浏览器/, /文件/, /后台任务/]);
  await expect(menu.getByRole("separator")).toHaveCount(1);
  await expect(menu.getByRole("menuitem", { name: /终端/ })).toHaveCount(0);
  await menu.getByRole("menuitem", { name: "后台任务" }).click();
  await expect.poll(() => dockTabNames(page)).toEqual(["文件", "后台任务"]);
  await expect(dockTab(page, "后台任务")).toHaveAttribute("aria-selected", "true");

  await addDockContent(page, "文件");
  await expect.poll(() => dockTabNames(page)).toEqual(["文件", "后台任务"]);
  await expect(dockTab(page, "文件")).toHaveAttribute("aria-selected", "true");
});

test("路径 4：菜单选浏览器新开空白页「新标签页」并聚焦地址栏；再选只激活这一个空白页", async ({ page, request }) => {
  await start(page, request);
  await addDockContent(page, "文件");
  await addDockContent(page, "浏览器");
  await expect(dockTab(page, "新标签页")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("textbox", { name: "网址" })).toBeFocused();

  await dockTab(page, "文件").click();
  await addDockContent(page, "浏览器");
  await expect(dockTab(page, "新标签页")).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => dockTabNames(page)).toEqual(["文件", "新标签页"]);
  expect((await fakeBrowserCalls(page)).filter((call) => call.method === "browser.open")).toHaveLength(1);
});

test("路径 5：切换标签不重建；文件树与看板列表的滚动、看板分段开合都保持", async ({ page, request }) => {
  await start(page, request, { extraEndedCommands: 30 });
  await openDockFiles(page);
  const tree = await scrollerIn(page, fileTree(page), "tree");
  await scrollTo(tree, 600);
  const treeTop = await scrollTopOf(tree);
  expect(treeTop).toBeGreaterThan(0);
  await markMounted(dockContent(page, DOCK_KEYS.files), "files");

  await openDockBoard(page);
  await expect(fileTree(page)).toBeHidden();
  const list = await scrollerIn(page, boardList(page), "board-list");
  const running = boardList(page).getByRole("button", { name: /^运行中/ });
  await running.click();
  await expect(running).toHaveAttribute("aria-expanded", "false");
  // 先收起分段再滚：收起会让列表变短，滚动位置随之收敛。
  await scrollTo(list, 400);
  const listTop = await scrollTopOf(list);
  expect(listTop).toBeGreaterThan(0);
  await markMounted(dockContent(page, DOCK_KEYS.board), "board");

  await dockTab(page, "文件").click();
  await expect(fileTree(page)).toBeVisible();
  await expect(mountProbe(page, "files")).toHaveCount(1);
  expect(await scrollTopOf(tree)).toBe(treeTop);

  await dockTab(page, "后台任务").click();
  await expect(boardList(page)).toBeVisible();
  await expect(mountProbe(page, "board")).toHaveCount(1);
  expect(await scrollTopOf(list)).toBe(listTop);
  await expect(running).toHaveAttribute("aria-expanded", "false");
});

test("路径 6：关掉「文件」「后台任务」只移除入口，再打开时阅读状态还在", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await fileTree(page).getByRole("button", { name: "展开目录 docs" }).click();
  await expect(fileTree(page).getByText("guides", { exact: true })).toBeVisible();
  await openBoardChild(page, REVIEWER_LABEL);

  for (const name of ["文件", "后台任务"]) {
    await dockTab(page, name).hover();
    await page.getByRole("button", { name: `关闭 ${name}`, exact: true }).click();
    await expect(dockTab(page, name)).toHaveCount(0);
  }
  await expect(dockPicker(page)).toBeVisible();

  await addDockContent(page, "文件");
  await expect(fileTree(page).getByText("guides", { exact: true })).toBeVisible();
  await addDockContent(page, "后台任务");
  await expect(boardChildHeader(page)).toContainText(REVIEWER_LABEL);
});

test("路径 7、23、24：网页标签从宿主镜像出现；Agent 新开的不激活不展开；正看着的网页开出弹窗跟过去、关掉回来源；关标签即关网页", async ({ page, request }) => {
  const t1 = browserTab("t1", { title: "Example Domain" });
  const child = browserTab("t-child", { title: "子 Agent 的页面", sessionId: REVIEWER_SESSION });
  await start(page, request, { browserTabs: [t1, child] });

  // Agent 新开网页：面板收起时不展开。
  const t2 = browserTab("t2", { title: "Agent 新开" });
  await pushBrowserState(page, browserState([t1, child, t2]));
  await expect(dockPanel(page)).toBeHidden();
  await expect(dockToggle(page)).toBeVisible();

  await openDock(page);
  // 子 Agent 的网页也显示在这个会话页上。
  await expect.poll(() => dockTabNames(page)).toEqual(["Example Domain", "子 Agent 的页面", "Agent 新开"]);
  await dockTab(page, "Example Domain").click();
  await expect(dockTab(page, "Example Domain")).toHaveAttribute("aria-selected", "true");

  // Agent 再新开：追加在末尾，不抢激活。
  const t3 = browserTab("t3", { title: "又一个页面" });
  await pushBrowserState(page, browserState([t1, child, t2, t3]));
  await expect.poll(() => dockTabNames(page)).toEqual(["Example Domain", "子 Agent 的页面", "Agent 新开", "又一个页面"]);
  await expect(dockTab(page, "Example Domain")).toHaveAttribute("aria-selected", "true");

  // 后台网页开出的弹窗不跟；正看着的网页开出的跟过去，关掉回到来源。
  const fromBackground = browserTab("t4", { title: "后台弹窗", openerId: "t2" });
  await pushBrowserState(page, browserState([t1, child, t2, t3, fromBackground]));
  await expect(dockTab(page, "Example Domain")).toHaveAttribute("aria-selected", "true");
  const popup = browserTab("t5", { title: "登录弹窗", openerId: "t1" });
  await pushBrowserState(page, browserState([t1, child, t2, t3, fromBackground, popup]));
  await expect(dockTab(page, "登录弹窗")).toHaveAttribute("aria-selected", "true");
  await pushBrowserState(page, browserState([t1, child, t2, t3, fromBackground]));
  await expect(dockTab(page, "Example Domain")).toHaveAttribute("aria-selected", "true");

  // 悬停出现的 × 与中键都关网页（宿主 close），不只是移除入口。
  await dockTab(page, "又一个页面").hover();
  await page.getByRole("button", { name: "关闭 又一个页面", exact: true }).click();
  await expect(dockTab(page, "又一个页面")).toHaveCount(0);
  await dockTab(page, "后台弹窗").click({ button: "middle" });
  await expect(dockTab(page, "后台弹窗")).toHaveCount(0);
  const closed = (await fakeBrowserCalls(page)).filter((call) => call.method === "browser.close").map((call) => call.args[0]);
  expect(closed).toEqual(["t3", "t4"]);
  await expect(dockTab(page, "Example Domain")).toHaveAttribute("aria-selected", "true");
});

test("路径 10：铺满隐藏对话主体但不卸载；切换标签保持铺满；「显示会话」还原", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await markMounted(dockContent(page, DOCK_KEYS.files), "files");
  await markMounted(page.getByRole("main"), "main");
  await addDockContent(page, "后台任务");
  await dockTab(page, "文件").click();

  await dockMaximize(page).click();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(mountProbe(page, "main")).toHaveCount(1);
  await expect(dockRestore(page)).toBeVisible();
  await dockTab(page, "后台任务").click();
  await expect(dockRestore(page)).toBeVisible();
  await expect(page.getByRole("main")).toBeHidden();
  await dockTab(page, "文件").click();
  await expect(mountProbe(page, "files")).toHaveCount(1);

  await dockRestore(page).click();
  await expect(page.getByRole("main")).toBeVisible();
  await expect(dockMaximize(page)).toBeVisible();
  await expect(mountProbe(page, "files")).toHaveCount(1);
});

test("路径 10：铺满时关掉最后一个标签或切到没有标签的会话，面板保持铺满、回到选择页，「显示会话」仍在", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await dockMaximize(page).click();
  await expect(page.getByRole("main")).toBeHidden();

  // 关掉最后一个标签：回到选择页，面板不收起也不还原，还原入口仍在。
  await dockTab(page, "文件").hover();
  await page.getByRole("button", { name: "关闭 文件", exact: true }).click();
  await expect(dockPicker(page)).toBeVisible();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(dockRestore(page)).toBeVisible();
  await dockRestore(page).click();
  await expect(page.getByRole("main")).toBeVisible();

  // 切到没有标签的会话：开合与铺满不变（路径 13），还原入口仍在。
  await openDockFiles(page);
  await dockMaximize(page).click();
  await sessionRow(page, EMPTY_TITLE).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${EMPTY_SESSION}$`));
  await expect(dockPicker(page)).toBeVisible();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(dockRestore(page)).toBeVisible();
  await dockRestore(page).click();
  await expect(page.getByRole("main")).toBeVisible();
});

test("路径 10：选择页也有「铺满」，点了同样占满对话列；键盘从 + 依次到铺满、收起", async ({ page, request }) => {
  await start(page, request);
  await openDock(page);
  await expect(dockPicker(page)).toBeVisible();
  await dockMaximize(page).click();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(dockPicker(page)).toBeVisible();
  await expect(dockRestore(page)).toBeVisible();
  await dockRestore(page).click();
  await expect(page.getByRole("main")).toBeVisible();
  await expect(dockMaximize(page)).toBeVisible();

  await dockAdd(page).focus();
  await page.keyboard.press("Tab");
  await expect(dockMaximize(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dockCollapse(page)).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dockPicker(page).getByRole("button", { name: /浏览器/ })).toBeFocused();
});

test("路径 13、14：同工作区切到另一会话显示它自己的标签组，开合与铺满不变；两边都开着文件时文件不重挂；切回恢复标签组与看板详情", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await openBoardChild(page, REVIEWER_LABEL);

  await sessionRow(page, EMPTY_TITLE).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${EMPTY_SESSION}$`));
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTabs(page)).toHaveCount(0);
  await expect(dockPicker(page)).toBeVisible();
  await dockPicker(page).getByRole("button", { name: "文件" }).click();

  await sessionRow(page, MAIN_TITLE).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${MAIN_SESSION}$`));
  await expect.poll(() => dockTabNames(page)).toEqual(["文件", "后台任务"]);
  await expect(dockTab(page, "后台任务")).toHaveAttribute("aria-selected", "true");
  // 14：看板回到原来的子会话详情（focus 按所属会话存放）。
  await expect(boardChildHeader(page)).toContainText(REVIEWER_LABEL);

  await dockTab(page, "文件").click();
  await markMounted(dockContent(page, DOCK_KEYS.files), "files");
  await dockMaximize(page).click();
  await sessionRow(page, EMPTY_TITLE).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${EMPTY_SESSION}$`));
  await expect(dockRestore(page)).toBeVisible();
  await expect(page.getByRole("main")).toBeHidden();
  await expect(dockTab(page, "文件")).toHaveAttribute("aria-selected", "true");
  // 同一工作区的「文件」共用一个实例。
  await expect(mountProbe(page, "files")).toHaveCount(1);
  await dockRestore(page).click();

  expect((await dockStoreState(page)).bySession).toEqual({
    [MAIN_SESSION]: { order: [DOCK_KEYS.files, DOCK_KEYS.board], active: DOCK_KEYS.files },
    [EMPTY_SESSION]: { order: [DOCK_KEYS.files], active: DOCK_KEYS.files },
  });
});

test("路径 15：切到另一个工作区的会话：同样按会话显示标签组，「文件」显示那个工作区的文件", async ({ page, request }) => {
  const OTHER_SESSION = 300;
  await start(page, request);
  const otherSession = { session_id: OTHER_SESSION, workspace_id: 8, title: "其他工作区的会话", session_type: "user", sidebar_parent_session_id: null, unstarted: false, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
  await seedState(request, OTHER_SESSION, transportState({ title: otherSession.title }));
  await page.route(`${API_ORIGIN}/workspaces`, async (route) => {
    const response = await route.fetch();
    const workspaces = await response.json() as unknown[];
    await route.fulfill({ json: [...workspaces, { workspace_id: 8, name: "其他工作区", root_path: "/other", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" }] });
  });
  await page.route(`${API_ORIGIN}/workspaces/8/sessions`, (route) => route.fulfill({ json: [otherSession] }));
  await page.route(`${API_ORIGIN}/sessions/${OTHER_SESSION}`, (route) => route.fulfill({ json: otherSession }));
  // 后注册的路由先匹配：工作区 8 的根目录换成另一套。
  await page.route(/\/workspaces\/8\/files\/directory/, (route) => route.fulfill({ json: {
    path: "", entries: [{ path: "other-only", name: "other-only", kind: "directory", symlink: false, hint: null }], next_cursor: null, total: 1,
  } }));
  await page.reload();

  await openDockFiles(page);
  await expect(fileTree(page).getByText("docs", { exact: true })).toBeVisible();
  await page.getByRole("treeitem", { name: otherSession.title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${OTHER_SESSION}$`));
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockPicker(page)).toBeVisible();
  await dockPicker(page).getByRole("button", { name: "文件" }).click();
  await expect(fileTree(page).getByText("other-only", { exact: true })).toBeVisible();
  await expect(fileTree(page).getByText("docs", { exact: true })).toHaveCount(0);
});

test("路径 16–19：看板进子会话详情再返回，列表滚动保持；命令就地展开；详情实时更新不跳走；切走再回来不重新订阅", async ({ page, request }) => {
  await start(page, request, { extraEndedCommands: 30 });
  await openDockBoard(page);

  // 18：命令在列表内展开。
  const testCommand = boardRow(page, "call-test").getByRole("button", { name: "npm test" });
  await testCommand.click();
  await expect(testCommand).toHaveAttribute("aria-expanded", "true");

  // 16：点子 Agent 行进入详情。
  const reviewerRow = boardRow(page, "delegate-review");
  await reviewerRow.scrollIntoViewIfNeeded();
  const list = await scrollerIn(page, boardList(page), "board-list");
  const listTop = await scrollTopOf(list);
  await reviewerRow.getByRole("button", { name: REVIEWER_LABEL }).click();
  await expect(boardChildHeader(page)).toContainText(REVIEWER_LABEL);
  await expect(boardList(page)).toBeHidden();
  await expect.poll(() => reviewerSubscriptions(page)).toBe(1);

  // 详情能滚动；切到文件再回来：不重新订阅，滚动位置不变。
  // 列表仍挂在详情下面（只是看不见），所以只在详情的根里找滚动容器。
  const detail = await scrollerIn(page, page.locator('[data-slot="board-child-session"]'), "child-detail");
  await scrollTo(detail, 300);
  const detailTop = await scrollTopOf(detail);
  await addDockContent(page, "文件");
  await dockTab(page, "后台任务").click();
  await expect(boardChildHeader(page)).toContainText(REVIEWER_LABEL);
  expect(await reviewerSubscriptions(page)).toBe(1);
  expect(await scrollTopOf(detail)).toBe(detailTop);

  // 19：停在详情时子会话继续更新，实时显示、不跳走。
  await appendReviewerProgress(request, "第 31 部分的新进展");
  await expect(boardChildHeader(page)).toContainText(REVIEWER_LABEL);
  // 不跳走：阅读位置不动；滚到底能看到新进展（虚拟列表只渲染视野附近的消息）。
  await page.waitForTimeout(300);
  expect(await scrollTopOf(detail)).toBe(detailTop);
  await detail.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await expect(dockContent(page, DOCK_KEYS.board).getByText("第 31 部分的新进展")).toBeVisible();

  // 17：返回列表，列表滚动与命令的展开保持；再进入重新订阅（返回即释放）。
  await page.getByRole("button", { name: "返回后台任务" }).click();
  await expect(boardList(page)).toBeVisible();
  expect(await scrollTopOf(list)).toBe(listTop);
  await expect(testCommand).toHaveAttribute("aria-expanded", "true");
  await reviewerRow.getByRole("button", { name: REVIEWER_LABEL }).click();
  await expect(boardChildHeader(page)).toContainText(REVIEWER_LABEL);
  await expect.poll(() => reviewerSubscriptions(page)).toBe(2);
});

test("路径 20：从会话侧栏摘要卡、时间线调用行进入：展开面板、激活「后台任务」，定位命令行或进入子会话详情", async ({ page, request }) => {
  await start(page, request);
  const card = page.getByRole("region", { name: "后台任务" });
  // 会话侧栏按对话视口宽度摆放，量完尺寸才定下是否常驻：等开关出现后按它的按下状态决定要不要点开。
  const railButton = page.getByRole("button", { name: /^会话侧栏/ });
  await expect(railButton).toBeVisible();
  if (await railButton.getAttribute("aria-pressed") !== "true") await railButton.click();
  await card.locator('[data-background-task="call-dev"]').getByRole("button", { name: "npm run dev" }).click();
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTab(page, "后台任务")).toHaveAttribute("aria-selected", "true");
  // 这条后台命令还没有展示数据、没有就地详情，定位只把它滚进视野。
  await expect(boardRow(page, "call-dev")).toBeInViewport();

  await dockCollapse(page).click();
  // 回合正常完成且有最终回复，过程默认收起：先展开过程再点委派那一行。
  await page.getByRole("button", { name: /展开过程/ }).click();
  await page.locator('[data-tool-call-id="delegate-test"] [data-slot="call-row"]').first().click();
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTab(page, "后台任务")).toHaveAttribute("aria-selected", "true");
  // 子 Agent 的委派行直接进它的子会话详情。
  await expect(boardChildHeader(page)).toContainText("检查测试");
});

test("路径 21：提议卡「在面板中审阅」打开提议标签，再点只激活", async ({ page, request }) => {
  await start(page, request);
  const review = page.locator('[data-slot="configuration-proposal-card"]').getByRole("button", { name: "在面板中审阅" });
  await review.click();
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
  await addDockContent(page, "文件");
  await review.click();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => dockTabNames(page)).toEqual([PROPOSAL_TAB, "文件"]);
});

test("路径 22：正在看的会话被删时看板回到列表；提议所属会话被删时它的标签组一并丢弃", async ({ page, request }) => {
  const TEMP_SESSION = 44;
  const TEMP_TITLE = "临时会话";
  await start(page, request);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: TEMP_SESSION, title: TEMP_TITLE } });
  await expect(sessionRow(page, TEMP_TITLE)).toBeVisible();

  // 看板能看任意会话（读取或来信打开的会话也落到这里）：在主会话的看板里看临时会话，再删掉它。
  await openDockBoard(page);
  await page.evaluate(async ({ owner, focus }) => {
    const modulePath = "/lib/background-tasks/board-view-store.ts";
    const { useBoardViewStore } = await import(/* @vite-ignore */ modulePath);
    useBoardViewStore.getState().setFocus(owner, focus);
  }, { owner: MAIN_SESSION, focus: { sessionId: TEMP_SESSION, title: TEMP_TITLE } });
  await expect(boardChildHeader(page)).toContainText(TEMP_TITLE);
  await deleteSession(page, TEMP_TITLE);
  await expect(boardList(page)).toBeVisible();
  await expect(boardChildHeader(page)).toHaveCount(0);

  await page.locator('[data-slot="configuration-proposal-card"]').getByRole("button", { name: "在面板中审阅" }).click();
  await expect(dockTab(page, PROPOSAL_TAB)).toBeVisible();
  await sessionRow(page, EMPTY_TITLE).click();
  await deleteSession(page, MAIN_TITLE);
  await expect(sessionRow(page, MAIN_TITLE)).toHaveCount(0);
  expect((await dockStoreState(page)).bySession[MAIN_SESSION]).toBeUndefined();
  await expect(dockTab(page, PROPOSAL_TAB)).toHaveCount(0);
});

async function deleteSession(page: Page, title: string) {
  const row = sessionRow(page, title);
  await row.hover();
  await row.getByRole("button", { name: `更多操作：${title}`, exact: true }).click();
  await page.getByRole("menuitem", { name: "删除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除", exact: true }).click();
  await expect(row).toHaveCount(0);
}

test("路径 25：去配置页面板隐藏，回来原样（不重挂、滚动保持）", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  const tree = await scrollerIn(page, fileTree(page), "tree");
  await scrollTo(tree, 500);
  const treeTop = await scrollTopOf(tree);
  await markMounted(dockContent(page, DOCK_KEYS.files), "files");

  await page.getByRole("button", { name: "系统配置", exact: true }).click();
  await expect(page).toHaveURL(/\/configuration\//);
  await expect(dockPanel(page)).toBeHidden();
  await expect(dockToggle(page)).toHaveCount(0);

  await sessionRow(page, MAIN_TITLE).click();
  await expect(page).toHaveURL(new RegExp(`/sessions/${MAIN_SESSION}$`));
  await expect(dockPanel(page)).toBeVisible();
  await expect(dockTab(page, "文件")).toHaveAttribute("aria-selected", "true");
  await expect(mountProbe(page, "files")).toHaveCount(1);
  expect(await scrollTopOf(tree)).toBe(treeTop);
});

test("键盘：Tab 依次经过标签、+、铺满、收起且都有名称；Delete 关闭聚焦的标签", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await addDockContent(page, "后台任务");
  await dockTab(page, "文件").focus();
  const focusedName = () => page.evaluate(() => {
    const element = document.activeElement as HTMLElement | null;
    return element?.getAttribute("aria-label") ?? element?.textContent?.trim() ?? "";
  });
  const names = [await focusedName()];
  for (let index = 0; index < 4; index += 1) {
    await page.keyboard.press("Tab");
    names.push(await focusedName());
  }
  expect(names).toEqual(["文件", "后台任务", "添加内容", "铺满右侧面板", "收起右侧面板"]);

  await dockTab(page, "文件").focus();
  await page.keyboard.press("Delete");
  await expect.poll(() => dockTabNames(page)).toEqual(["后台任务"]);
});
