import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
import { installFakeDesktopHost, pushBrowserPageQuote } from "./fake-desktop-host";
import { annotationBox, dragSelect, quoteSelection, submitAnnotation } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 选中文字的批注框，与摘录的字数上限：超了就不给「摘录」并写明字数，不截断——截掉的部分用户看不见，会以为整段都给了模型。
 * 上限的事实源在 `electron/shared/quote-limits.ts`，后端最终裁决。
 */
const SESSION_ID = 42;
const LONG = "甲".repeat(7_900);

async function open(page: Page, reply: string) {
  await installFakeDesktopHost(page, { platform: "darwin" });
  await stubWorkspaceFiles(page, { files: { "docs/report.md": { size: 80, kind: "markdown" }, "docs/a.py": { size: 40 } } });
  await seedState(page.request, SESSION_ID, completedState(1,
    { id: "u-1", parts: [{ type: "text", text: "说说", status: "completed" }] },
    [{ type: "text", text: reply, status: "completed", finalReply: true }]));
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(input(page)).toBeEditable();
}

const input = (page: Page) => page.getByLabel("消息输入", { exact: true });
const reply = (page: Page) => page.locator('[data-role="assistant"]');
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');
const quotes = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
/** 三击选中回复里以 `start` 开头的那一段（长段落只点第一行）。 */
const selectParagraph = (page: Page, start: string) => reply(page).getByText(start).click({ clickCount: 3, position: { x: 10, y: 10 } });

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "批注" } });
});

test("批注框：Shift+回车换行，回车连同批注加进输入框，光标随之进输入框", async ({ page }) => {
  await open(page, "第一段文字\n\n第二段文字");
  await selectParagraph(page, "第一段文字");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await expect(annotationBox(page)).toBeFocused();
  await page.keyboard.type("第一行");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("第二行");
  await expect(quotes(page)).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(quotes(page)).toContainText("带批注");
  await expect(input(page)).toBeFocused();
  await quotes(page).getByRole("button", { name: /^查看摘录/ }).click();
  await expect(page.getByLabel("摘录批注")).toHaveValue("第一行\n第二行");
});

// 潜在缺陷：选词的回车被当成写完，批注只有半截拼音就加了进去。
test("输入法选词的回车不提交", async ({ page }) => {
  await open(page, "第一段文字\n\n第二段文字");
  await selectParagraph(page, "第一段文字");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await expect(annotationBox(page)).toBeFocused();
  await annotationBox(page).evaluate((box) => {
    box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, keyCode: 229, bubbles: true, cancelable: true }));
  });
  await expect(annotationBox(page)).toBeVisible();
  await expect(quotes(page)).toHaveCount(0);
});

test("Esc 放弃；空着点到别处就关，写了字点到别处不丢", async ({ page }) => {
  await open(page, "第一段文字\n\n第二段文字");
  const start = async () => {
    await selectParagraph(page, "第一段文字");
    await toolbar(page).getByRole("button", { name: "摘录" }).click();
    await expect(annotationBox(page)).toBeFocused();
  };
  await start();
  await page.keyboard.type("不要了");
  await page.keyboard.press("Escape");
  await expect(annotationBox(page)).toHaveCount(0);
  await start();
  await expect(annotationBox(page)).toHaveValue("");
  await reply(page).getByText("第二段文字").click();
  await expect(annotationBox(page)).toHaveCount(0);
  await start();
  await page.keyboard.type("写了一半");
  await reply(page).getByText("第二段文字").click();
  await expect(annotationBox(page)).toHaveValue("写了一半");
  await annotationBox(page).press("Enter");
  await expect(quotes(page)).toHaveCount(1);
  await expect(quotes(page)).toContainText("第一段文字");
});

// 批注框开着时在别处选中文字，选区仍归批注框：加进去的是原来那一段。
test("批注写到一半去选另一段：加进去的仍是原来那段", async ({ page }) => {
  await open(page, "第一段文字\n\n第二段文字");
  await selectParagraph(page, "第一段文字");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await page.keyboard.type("说这段");
  await dragSelect(page, reply(page), "第二段", "文字");
  await annotationBox(page).press("Enter");
  await expect(quotes(page)).toHaveText([/第一段文字/]);
});

test("单条超过 8,000 字：浮条写明字数、没有「摘录」，右键与 ⌘L 也不给", async ({ page }) => {
  await open(page, `${LONG}${"乙".repeat(300)}\n\n结尾`);
  await selectParagraph(page, "甲甲甲");
  await expect(toolbar(page)).toContainText("已选 8,200 字，最多摘录 8,000 字");
  await expect(toolbar(page).getByRole("button")).toHaveText(["复制"]);
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await expect(annotationBox(page)).toHaveCount(0);
  await reply(page).getByText("甲甲甲").click({ button: "right", position: { x: 10, y: 10 } });
  await expect(page.getByRole("menuitem", { name: /^复制\s/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^摘录/ })).toHaveCount(0);
});

// 潜在缺陷：合计超了要到发送时才被后端拒绝，或写完批注才说放不下、批注白写。
test("一条消息合计超过 20,000 字：放不下的不给「摘录」并写明还能加多少，删掉一条又能加；网页推来的同样拦下", async ({ page }) => {
  await open(page, `${LONG}\n\n结尾`);
  for (let count = 1; count <= 2; count++) {
    await selectParagraph(page, "甲甲甲");
    await quoteSelection(page);
    await expect(quotes(page)).toHaveCount(count);
  }
  await selectParagraph(page, "甲甲甲");
  await expect(toolbar(page)).toContainText("这条消息的摘录最多 20,000 字，还能加 4,200 字");
  await expect(toolbar(page).getByRole("button", { name: "摘录" })).toHaveCount(0);

  await pushBrowserPageQuote(page, { tabId: "t1", sessionId: SESSION_ID, text: "网".repeat(5_000), url: "https://example.com" });
  await expect(page.getByText("一条消息的摘录最多 20,000 字，这段放不下，没有添加")).toBeVisible();
  await expect(quotes(page)).toHaveCount(2);

  await quotes(page).first().getByRole("button", { name: /^移除摘录/ }).click();
  await selectParagraph(page, "甲甲甲");
  await quoteSelection(page);
  await expect(quotes(page)).toHaveCount(2);
});

// 同一个键在文件阅读器里有两种去处：选中了文字就摘录，没有选中才添加整个文件。
test("文件阅读器的 ⌘L：有选区时摘录，没有选区时添加整个文件；工具栏按钮只添加文件", async ({ page }) => {
  await open(page, "[打开报告](docs/report.md)");
  await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text: "第一段文字\n\n第二段文字", offset: 0, next_offset: null, size: 40 } }));
  await page.getByRole("link", { name: "打开报告" }).click();
  const surface = page.getByTestId("workspace-files-surface");
  const keys = (await appKeys(page)).shortcut("addToChat");
  await surface.getByText("第一段文字").click({ clickCount: 3 });
  await page.keyboard.press(keys);
  await submitAnnotation(page, "这段");
  await expect(quotes(page)).toContainText("report.md · L1");
  const files = input(page).locator("[data-workspace-reference]");
  await expect(files).toHaveCount(0);

  await surface.getByText("第二段文字").click();
  await surface.getByRole("button", { name: "查找文件内容" }).focus();
  await page.keyboard.press(keys);
  await expect(files).toHaveCount(1);
  await expect(quotes(page)).toHaveCount(1);

  // 选中文字时按钮仍是添加文件：已在草稿里，提示重复，不打开批注框。
  await surface.getByText("第一段文字").click({ clickCount: 3 });
  await surface.getByRole("button", { name: "添加到对话" }).click();
  await expect(page.getByText("这些引用已在当前草稿中")).toBeVisible();
  await expect(annotationBox(page)).toHaveCount(0);
});

// 批注框开着时切到没有输入框的界面：先收起，回来接着写。
test("批注写到一半切去配置页：框收起，回来时字还在", async ({ page }) => {
  await open(page, "第一段文字\n\n第二段文字");
  await selectParagraph(page, "第一段文字");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await page.keyboard.type("写了一半");
  await page.getByRole("button", { name: "系统配置" }).click();
  await expect(page).toHaveURL(/configuration/);
  await expect(annotationBox(page)).toHaveCount(0);
  await page.getByRole("treeitem", { name: "批注" }).click();
  await expect(annotationBox(page)).toHaveValue("写了一半");
});

/** 打开一份文件，返回阅读区。 */
async function openFile(page: Page, file: string, text: string) {
  await open(page, `[打开文件](docs/${file})\n\n[另一份](docs/report.md)`);
  await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text, offset: 0, next_offset: null, size: text.length } }));
  await page.getByRole("link", { name: "打开文件" }).click();
  return page.getByTestId("workspace-files-surface");
}

// 潜在缺陷：只听阅读区里的松开，拖出去再松开时选区亮着却没有浮条，⌘L 误以为没选、把整个文件加进去。
for (const [name, file, text] of [["源码", "a.py", "first = 1\nsecond = 2\nthird = 3\n"], ["渲染", "report.md", "first 段\n\nsecond 段\n\nthird 段"]] as const) test(`文件阅读器${name}视图：拖到外面才松开也算选中，⌘L 摘录的是阅读区里的那一段`, async ({ page }) => {
  const surface = await openFile(page, file, text);
  const line = (await surface.getByText("third").first().boundingBox())!;
  const left = (await surface.boundingBox())!.x;
  await page.mouse.move(line.x + 30, line.y + line.height / 2);
  await page.mouse.down();
  await page.mouse.move(line.x + 20, line.y - 10, { steps: 4 });
  await page.mouse.move(left - 80, line.y - 20, { steps: 6 });
  await page.mouse.up();
  await expect(toolbar(page).getByRole("button", { name: "摘录" })).toBeVisible();
  await surface.getByRole("button", { name: "查找文件内容" }).focus();
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await submitAnnotation(page);
  await expect(quotes(page)).toContainText(file);
  await expect(input(page).locator("[data-workspace-reference]")).toHaveCount(0);
});

// 浮条关了、选区还亮着：⌘L 仍是摘录这一段；只选中空行时什么也不加。
test("源码里选区还亮着时 ⌘L 不会退回去添加整个文件", async ({ page }) => {
  const surface = await openFile(page, "a.py", "first = 1\n\n\n\nlast = 5\n");
  const keys = (await appKeys(page)).shortcut("addToChat");
  await surface.getByText("first").click({ clickCount: 3 });
  await page.keyboard.press(keys);
  await expect(annotationBox(page)).toBeFocused();
  await surface.getByRole("button", { name: "查找文件内容" }).click();
  await expect(annotationBox(page)).toHaveCount(0);
  await page.keyboard.press(keys);
  await submitAnnotation(page);
  await expect(quotes(page)).toContainText("a.py · L1");

  const lines = surface.locator(".cm-line");
  const [from, to] = [(await lines.nth(1).boundingBox())!, (await lines.nth(3).boundingBox())!];
  await page.mouse.move(from.x + 5, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 5, to.y + to.height / 2, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.press(keys);
  await expect(annotationBox(page)).toHaveCount(0);
  await expect(input(page).locator("[data-workspace-reference]")).toHaveCount(0);
  await expect(quotes(page)).toHaveCount(1);
});

// 潜在缺陷：批注框随它的来源一起没了，写的字白写。只有 Esc 是放弃。
test("批注写到一半去看另一个文件、收起面板：连同批注直接加进输入框，不丢", async ({ page }) => {
  const surface = await openFile(page, "a.py", "first = 1\nsecond = 2\n");
  const write = async (text: string, note: string) => {
    await surface.getByText(text).first().click({ clickCount: 3 });
    await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
    await expect(annotationBox(page)).toBeFocused();
    await page.keyboard.type(note);
  };
  await write("first", "看另一份时");
  await page.getByRole("link", { name: "另一份" }).click();
  await expect(annotationBox(page)).toHaveCount(0);
  await expect(quotes(page)).toHaveCount(1);
  await page.getByRole("link", { name: "打开文件" }).click();
  await write("second", "收起面板时");
  await page.getByRole("button", { name: "收起右侧面板" }).click();
  await expect(quotes(page)).toHaveCount(2);
  for (const [index, note] of ["看另一份时", "收起面板时"].entries()) {
    await quotes(page).nth(index).getByRole("button", { name: /^查看摘录/ }).click();
    await expect(page.getByLabel("摘录批注")).toHaveValue(note);
    await page.keyboard.press("Escape");
    await expect(page.getByLabel("摘录批注")).toHaveCount(0);
  }
});

test("批注写到一半切到别的会话：不加进别的会话，提示没有保存", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 43, title: "另一个" } });
  await open(page, "第一段文字\n\n第二段文字");
  await selectParagraph(page, "第一段文字");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await page.keyboard.type("写了一半");
  await page.getByRole("treeitem", { name: "另一个" }).click();
  await expect(page).toHaveURL(/sessions\/43$/);
  await expect(page.getByText("写了一半的批注没有保存")).toBeVisible();
  await expect(quotes(page)).toHaveCount(0);
});

// 潜在缺陷：按键落在 body 上被忽略，摘录的还是扩选之前那一小段。
test("拖选后用 Shift+方向键扩选：摘录的是扩大后的文字", async ({ page }) => {
  await open(page, "alpha beta gamma\n\n第二段");
  await dragSelect(page, reply(page), "alpha", "alpha");
  for (let index = 0; index < 5; index++) await page.keyboard.press("Shift+ArrowRight");
  await quoteSelection(page);
  await expect(quotes(page)).toContainText("alpha beta");
});

test("批注写好后摘录变多、放不下：框和字都留着并说明，腾出地方接着加", async ({ page }) => {
  await open(page, `${LONG}\n\n${"乙".repeat(5_000)}`);
  for (let count = 1; count <= 2; count++) {
    await selectParagraph(page, "乙乙乙");
    await quoteSelection(page);
    await expect(quotes(page)).toHaveCount(count);
  }
  await selectParagraph(page, "甲甲甲");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await page.keyboard.type("别丢");
  await pushBrowserPageQuote(page, { tabId: "t1", sessionId: SESSION_ID, text: "网".repeat(5_000), url: "https://example.com" });
  await expect(quotes(page)).toHaveCount(3);
  await annotationBox(page).press("Enter");
  await expect(page.locator('[data-slot="quote-annotation"]')).toContainText("还能加 5,000 字");
  await expect(annotationBox(page)).toHaveValue("别丢");
  await quotes(page).first().getByRole("button", { name: /^移除摘录/ }).click();
  await annotationBox(page).press("Enter");
  await expect(annotationBox(page)).toHaveCount(0);
  await expect(quotes(page)).toHaveCount(3);
  await expect(quotes(page).last()).toContainText("带批注");
});

// 余量是草稿的事实：眼前的选区不动，删掉一条后「摘录」就该回来。
test("放不下时删掉一条摘录，浮条随即给出「摘录」", async ({ page }) => {
  await open(page, `${LONG}\n\n结尾`);
  for (let count = 1; count <= 2; count++) {
    await selectParagraph(page, "甲甲甲");
    await quoteSelection(page);
  }
  await selectParagraph(page, "甲甲甲");
  await expect(toolbar(page)).toContainText("还能加 4,200 字");
  await quotes(page).first().getByRole("button", { name: /^移除摘录/ }).click();
  await expect(toolbar(page).getByRole("button", { name: "摘录" })).toBeVisible();
});

test("批注写到一半右键另一段：没有「摘录」", async ({ page }) => {
  await open(page, "第一段文字\n\n第二段文字");
  await selectParagraph(page, "第一段文字");
  await toolbar(page).getByRole("button", { name: "摘录" }).click();
  await page.keyboard.type("说这段");
  await selectParagraph(page, "第二段文字");
  await reply(page).getByText("第二段文字").click({ button: "right", position: { x: 10, y: 10 } });
  await expect(page.getByRole("menuitem", { name: /^复制\s/ })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: /^摘录/ })).toHaveCount(0);
});

// 编辑器靠选中一行来标出大纲跳到的位置，那不是用户选的文字。
test("源码里点大纲只是定位：⌘L 仍添加整个文件", async ({ page }) => {
  const surface = await openFile(page, "report.md", "# 甲标题\n\n正文\n\n## 乙标题\n\n正文");
  await surface.getByRole("button", { name: "查看源码", exact: true }).click();
  await surface.getByRole("button", { name: "大纲", exact: true }).click();
  await page.getByRole("navigation", { name: "文档大纲" }).getByRole("button", { name: "乙标题" }).click();
  await surface.getByRole("button", { name: "查找文件内容" }).focus();
  await page.keyboard.press((await appKeys(page)).shortcut("addToChat"));
  await expect(input(page).locator("[data-workspace-reference]")).toHaveCount(1);
  await expect(annotationBox(page)).toHaveCount(0);
});
