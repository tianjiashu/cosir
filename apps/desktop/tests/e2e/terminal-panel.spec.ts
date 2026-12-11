import { expect, test, type Page } from "@playwright/test";
import { API_ORIGIN as origin } from "./e2e-env";
import { appKeys } from "./app-keys";
import { annotationBox, PRESS_MS, submitAnnotation } from "./text-selection-helpers";


test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: 42, title: "终端面板" } });
});

const panel = (page: Page) => page.getByRole("region", { name: "终端面板" });
const screen = (page: Page, terminalSessionId: string) => page.locator(`[data-terminal-session="${terminalSessionId}"] .xterm-rows`);

test("页头入口打开底部面板并自动新建终端，输入有回显", async ({ page }) => {
  await page.goto("/sessions/42");
  const entry = page.getByRole("button", { name: /^终端，/ });
  await expect(entry).toHaveAttribute("aria-pressed", "false");
  await entry.click();

  await expect(entry).toHaveAttribute("aria-pressed", "true");
  await expect(panel(page)).toBeVisible();
  // 只有一个会话：标签显示「终端」不编号，仍可关闭。
  await expect(panel(page).getByRole("tab")).toHaveText(["终端"]);
  await expect(panel(page).getByRole("button", { name: /^关闭 终端/ })).toHaveCount(1);
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await expect(entry).toContainText("1");

  // 打开面板时焦点落在终端：直接键入即可。
  await page.keyboard.type("echo hi");
  await page.keyboard.press("Enter");
  await expect(screen(page, "term-1")).toContainText("term-1 $ echo hi");
});

test("「+」新建后按序编号，切换标签不丢内容，有命令运行才确认关闭", async ({ page, request }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await page.keyboard.type("first");

  await panel(page).getByRole("button", { name: "新建终端" }).click();
  await expect(panel(page).getByRole("tab")).toHaveText(["终端 1", "终端 2"]);
  await expect(panel(page).getByRole("tab", { name: "终端 2" })).toHaveAttribute("aria-selected", "true");
  await expect(screen(page, "term-2")).toContainText("term-2 $");
  await page.keyboard.type("second");
  await expect(screen(page, "term-2")).toContainText("second");

  await panel(page).getByRole("tab", { name: "终端 1" }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $ first");
  await panel(page).getByRole("tab", { name: "终端 2" }).click();
  await expect(screen(page, "term-2")).toContainText("second");

  // 有命令在执行：关闭前确认。
  await request.post(`${origin}/__test__/terminal/command`, { data: { sessionId: 42, terminalSessionId: "term-2", running: true } });
  await panel(page).getByRole("button", { name: "关闭 终端 2" }).click();
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
  await expect(dialog).toContainText("正在运行的程序");
  await dialog.getByRole("button", { name: "关闭终端" }).click();
  await expect(panel(page).getByRole("tab")).toHaveText(["终端"]);
  await expect(page.getByRole("button", { name: /^终端，1 个运行中会话/ })).toBeVisible();

  // 最后一个终端同样可关；空闲时不确认，直接关闭并收起面板，再次打开自动新建。
  await panel(page).getByRole("button", { name: "关闭 终端" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(panel(page)).toBeHidden();
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(panel(page).getByRole("tab")).toHaveText(["终端"]);
  await expect(screen(page, "term-3")).toContainText("term-3 $");
});

test("关闭请求在途时新建的终端：旧回执不收起面板、不清掉新终端的选中", async ({ page }) => {
  await page.goto("/sessions/42");
  const entry = page.getByRole("button", { name: /^终端，/ });
  await entry.click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  let finished!: () => void;
  const done = new Promise<void>((resolve) => (finished = resolve));
  await page.route("**/sessions/42/terminal/sessions/term-1", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    held();
    await gate;
    await route.continue();
    finished();
  });
  await panel(page).getByRole("button", { name: "关闭 终端", exact: true }).click();
  await holding;
  await panel(page).getByRole("button", { name: "新建终端", exact: true }).click();
  await expect(screen(page, "term-2")).toContainText("term-2 $");
  release();
  await done;
  await expect(panel(page).getByRole("tab")).toHaveText(["终端"]);
  await expect(panel(page)).toBeVisible();
  await expect(entry).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator('[data-terminal-session="term-2"]')).toHaveAttribute("data-active", "true");
});

test("关闭面板只收起：会话保持，重新打开画面仍在，不再新建", async ({ page }) => {
  await page.goto("/sessions/42");
  const entry = page.getByRole("button", { name: /^终端，/ });
  await entry.click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await page.keyboard.type("keep me");

  await panel(page).getByRole("button", { name: "关闭终端面板" }).click();
  await expect(panel(page)).toBeHidden();
  await expect(entry).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press((await appKeys(page)).shortcut("toggleTerminal"));
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole("tab")).toHaveText(["终端"]);
  await expect(screen(page, "term-1")).toContainText("keep me");
  await expect(page.locator("[data-terminal-session]")).toHaveCount(1);
});

test("已结束会话只在查看时挂载视图，切走即释放", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await panel(page).getByRole("button", { name: "新建终端" }).click();
  await expect(screen(page, "term-2")).toContainText("term-2 $");
  await page.keyboard.type("bye");
  await expect(screen(page, "term-2")).toContainText("bye");

  await panel(page).getByRole("button", { name: "关闭 终端 2" }).click();
  await expect(panel(page).getByRole("tab")).toHaveText(["终端"]);
  // 用户关闭的会话不再查看：xterm 与连接随即释放。
  await expect(page.locator("[data-terminal-session]")).toHaveCount(1);

  await panel(page).getByRole("button", { name: /^已结束的终端/ }).click();
  const endedItem = page.getByRole("menuitem").filter({ hasText: "已关闭" });
  await endedItem.click();
  await expect(screen(page, "term-2")).toContainText("bye");
  await expect(page.locator("[data-terminal-session]")).toHaveCount(2);

  await panel(page).getByRole("tab", { name: "终端 1" }).click();
  await expect(page.locator("[data-terminal-session]")).toHaveCount(1);
  await expect(page.locator('[data-terminal-session="term-1"]')).toHaveCount(1);
});

test("会话在后端失效时停止重连并平静提示，snapshot 移除后释放视图", async ({ page, request }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");

  await request.post(`${origin}/__test__/terminal/expire`, { data: { sessionId: 42 } });
  await expect(panel(page).getByTestId("terminal-status")).toContainText("已不在后端");
  await expect(panel(page).getByTestId("terminal-status").getByRole("button", { name: "新建终端" })).toBeVisible();
  await expect(panel(page).locator(".text-destructive")).toHaveCount(0);

  await request.post(`${origin}/__test__/terminal/sync`, { data: { sessionId: 42 } });
  await expect(panel(page).getByRole("tab")).toHaveCount(0);
  await expect(page.locator("[data-terminal-session]")).toHaveCount(0);
  await expect(panel(page)).toContainText("没有运行中的终端");
});

test("「+」旁的下拉选 shell 新建，非默认 shell 在标签上标出", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");

  await panel(page).getByRole("button", { name: "选择 shell" }).click();
  await expect(page.getByRole("menuitem", { name: /sh.*Agent 协作受限/ })).toBeVisible();
  await page.getByRole("menuitem", { name: /^bash/ }).click();
  await expect(panel(page).getByRole("tab")).toHaveText(["终端 1", "终端 2bash"]);
  await expect(panel(page).getByRole("tab", { name: /终端 2/ })).toHaveAttribute("aria-selected", "true");
});

test("搜索只跟随可见会话：切换标签或收起面板即关闭", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  const search = panel(page).getByRole("search");

  await page.keyboard.press((await appKeys(page)).shortcut("terminalSearch"));
  await expect(search).toBeVisible();
  await search.getByRole("textbox", { name: "在终端中搜索" }).fill("term");

  // 新建并切到另一个会话：搜索不跟过去。
  await panel(page).getByRole("button", { name: "新建终端" }).click();
  await expect(panel(page).getByRole("tab", { name: "终端 2" })).toHaveAttribute("aria-selected", "true");
  await expect(search).toHaveCount(0);
  await panel(page).getByRole("tab", { name: "终端 1" }).click();
  await expect(search).toHaveCount(0);

  // 收起再打开面板：搜索同样已关闭。
  await page.keyboard.press((await appKeys(page)).shortcut("terminalSearch"));
  await expect(search).toBeVisible();
  await panel(page).getByRole("button", { name: "关闭终端面板" }).click();
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(panel(page)).toBeVisible();
  await expect(search).toHaveCount(0);
});

test("右键菜单给出复制、粘贴、查找、复制全部输出；已打开的查找条再按 Ctrl/Cmd+F 会重新聚焦", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");

  // 右键在空白处：macOS 上 xterm 会先选中右键处的词，空白处没有词可选。
  const pane = page.locator('[data-terminal-session="term-1"]');
  const box = await pane.boundingBox();
  await page.mouse.click(box!.x + box!.width - 20, box!.y + box!.height - 20, { button: "right" });
  const menu = page.getByRole("menu");
  // 没有选区时没有「摘录」。
  await expect(menu.getByRole("menuitem")).toHaveText([/^复制/, /^粘贴/, /^查找/, "复制全部输出"]);
  await expect(menu.getByRole("menuitem", { name: /^复制(?!全部)/ })).toHaveAttribute("data-disabled", "");
  await expect(menu.getByRole("menuitem", { name: /^粘贴/ })).not.toHaveAttribute("data-disabled", "");

  await menu.getByRole("menuitem", { name: /^查找/ }).click();
  const input = panel(page).getByRole("search").getByRole("textbox", { name: "在终端中搜索" });
  await expect(input).toBeFocused();

  // 焦点回到终端后查找条仍开着，再按一次快捷键要把焦点拉回输入框。
  await pane.locator(".xterm-screen").click();
  await expect(input).not.toBeFocused();
  await page.keyboard.press((await appKeys(page)).shortcut("terminalSearch"));
  await expect(input).toBeFocused();
});

test("面板收起时异常退出在页头标红，打开面板即视为看过", async ({ page, request }) => {
  await page.goto("/sessions/42");
  const entry = page.getByRole("button", { name: /^终端，/ });
  // 页头只画状态点不画数字：会话数在无障碍标签与 tooltip 里，红点只表示「有没看过的异常结束」。
  const attention = entry.locator('[data-status-dot="attention"]');
  await entry.click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await panel(page).getByRole("button", { name: "新建终端" }).click();
  await expect(screen(page, "term-2")).toContainText("term-2 $");
  await panel(page).getByRole("button", { name: "关闭终端面板" }).click();
  await expect(entry).toHaveAccessibleName(/^终端，2 个运行中会话/);
  await expect(attention).toHaveCount(0);

  // 正常退出（0）不提醒；非 0 退出标红并在入口说明是哪个终端。
  await request.post(`${origin}/__test__/terminal/exit`, { data: { sessionId: 42, terminalSessionId: "term-1", exitCode: 0 } });
  await expect(entry).toHaveAccessibleName(/^终端，1 个运行中会话/);
  await expect(attention).toHaveCount(0);
  await request.post(`${origin}/__test__/terminal/exit`, { data: { sessionId: 42, terminalSessionId: "term-2", exitCode: 2 } });
  await expect(attention).toHaveCount(1);
  await expect(entry).toHaveAccessibleName(/「终端 2」异常结束（退出码 2）/);

  // 打开面板即视为看过；没有活跃会话时照常自动新建一个，红点消失。
  await entry.click();
  await expect(screen(page, "term-3")).toContainText("term-3 $");
  await expect(attention).toHaveCount(0);
  await panel(page).getByRole("button", { name: "关闭终端面板" }).click();
  await expect(entry).toHaveAccessibleName(/^终端，1 个运行中会话/);
  await expect(attention).toHaveCount(0);
});


test("Agent 填入命令展开面板、选中那个终端，但焦点留在输入框：首次打开、收起后再展开、开着时切到别的标签都一样", async ({ page, request }) => {
  await page.goto("/sessions/42");
  const input = page.getByLabel("消息输入");
  const entry = page.getByRole("button", { name: /^终端，/ });
  const create = async () => (await (await request.post(`${origin}/sessions/42/terminal/sessions`, { data: { shell: "auto" } })).json()).terminalSessionId as string;
  const prefill = (terminalSessionId: string) => request.post(`${origin}/__test__/terminal/prefill`, { data: { sessionId: 42, terminalSessionId } });
  const typeAndExpectComposer = async (text: string) => {
    await expect(input).toBeFocused();
    await page.keyboard.type(text);
    await expect(input).toContainText(text);
  };

  // 首次打开：面板从未打开过，窗格随自动展开才挂载。
  const first = await create();
  await expect(entry).toHaveAccessibleName(/^终端，1 个运行中会话/);
  await input.click();
  await page.keyboard.type("draft");
  await prefill(first);
  await expect(panel(page)).toBeVisible();
  await expect(page.locator(`[data-terminal-session="${first}"]`)).toHaveAttribute("data-active", "true");
  await typeAndExpectComposer("-a");
  await expect(screen(page, first)).not.toContainText("-a");

  // 开着时 Agent 填入另一个终端：切到它，焦点不动。
  const second = await create();
  await expect(panel(page).getByRole("tab")).toHaveCount(2);
  await input.click();
  await prefill(second);
  await expect(page.locator(`[data-terminal-session="${second}"]`)).toHaveAttribute("data-active", "true");
  await typeAndExpectComposer("-b");

  // 收起后（窗格已挂载）再由填入展开。
  await panel(page).getByRole("button", { name: "关闭终端面板" }).click();
  await expect(panel(page)).toBeHidden();
  await input.click();
  await request.post(`${origin}/__test__/terminal/exit`, { data: { sessionId: 42, terminalSessionId: second, exitCode: 0 } });
  const third = await create();
  await expect(entry).toHaveAccessibleName(/^终端，2 个运行中会话/);
  await prefill(third);
  await expect(panel(page)).toBeVisible();
  await typeAndExpectComposer("-c");

  // 用户自己切标签仍然拿焦点。
  await panel(page).getByRole("tab").first().click();
  await expect(page.locator(`[data-terminal-session="${first}"] .xterm-helper-textarea`)).toBeFocused();
});

/** 三击终端第一行（xterm 自己的选区，整行选中）；返回这一行的位置。行元素由 xterm 渲染，按坐标点击。 */
async function tripleClickFirstRow(page: Page) {
  const row = (await screen(page, "term-1").locator("> div").first().boundingBox())!;
  await page.mouse.click(row.x + 30, row.y + row.height / 2, { clickCount: 3 });
  return row;
}

// 目的：终端里看到的输出能交给对话；潜在缺陷：xterm 的选区浏览器原生选区够不到，浮条不出现、⌘L 不接；摘录不带出处。
test("选中终端文字出浮条：⌘L 打开批注框，连同批注加入输入框，摘录出处为终端输出", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await page.keyboard.type("echo hello-terminal");
  await page.keyboard.press("Enter");
  await expect(screen(page, "term-1")).toContainText("term-1 $ echo hello-terminal");

  // 三击选中第一行（xterm 自己的选区）。
  await tripleClickFirstRow(page);
  const toolbar = page.locator('[data-slot="selection-toolbar"]');
  await expect(toolbar.getByRole("button", { name: "摘录" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("terminal-selection-toolbar.png") });
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  // 批注写进批注框，不落进终端。
  await submitAnnotation(page, "这行什么意思");
  const quote = page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
  await expect(quote).toContainText("终端输出");
  await expect(quote).toContainText("term-1 $");
  await expect(quote).toContainText("带批注");
  await expect(toolbar).toHaveCount(0);
});

// 潜在缺陷：放弃批注后焦点落空，接着敲的命令没进终端。
test("终端里 Esc 放弃批注：焦点回到终端，接着敲进终端", async ({ page }) => {
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await page.keyboard.type("echo one");
  await page.keyboard.press("Enter");
  await expect(screen(page, "term-1")).toContainText("echo one");
  await tripleClickFirstRow(page);
  await expect(page.locator('[data-slot="selection-toolbar"]')).toBeVisible();
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await expect(annotationBox(page)).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(annotationBox(page)).toHaveCount(0);
  await page.keyboard.type("echo two");
  await expect(screen(page, "term-1")).toContainText("echo two");
});

// 目的：右键菜单与浮条是同一个动作，加完光标进输入框（不还给终端）；「复制全部输出」复制缓冲区里的全部文字。
test("右键「摘录」加入输入框；「复制全部输出」复制整个缓冲区", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/sessions/42");
  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(screen(page, "term-1")).toContainText("term-1 $");
  await page.keyboard.type("echo first-line");
  await page.keyboard.press("Enter");
  await expect(screen(page, "term-1")).toContainText("echo first-line");

  const row = await tripleClickFirstRow(page);
  await page.mouse.click(row.x + 30, row.y + row.height / 2, { button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText([/^复制/, /^摘录/, /^粘贴/, /^查找/, "复制全部输出"]);
  await menu.getByRole("menuitem", { name: /^摘录/ }).click({ delay: PRESS_MS });
  await submitAnnotation(page);
  await expect(page.locator('[data-slot="composer-quotes"] [data-quote-bar]')).toContainText("终端输出");
  await expect(page.getByLabel("消息输入", { exact: true })).toBeFocused();

  const pane = page.locator('[data-terminal-session="term-1"]');
  const box = (await pane.boundingBox())!;
  await page.mouse.click(box.x + box.width - 20, box.y + box.height - 20, { button: "right" });
  await page.getByRole("menuitem", { name: "复制全部输出" }).click();
  await expect(page.getByText("已复制全部输出")).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("term-1 $ echo first-line");
  expect(copied).not.toMatch(/\s$/);
});
