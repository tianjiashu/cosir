import { expect, test, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { dragSelect, PRESS_MS, quoteSelection, sendQuotes } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 选中什么就是什么：复制与摘录都只取高亮的部分，不多带一行一列，也不因为少选一个字就丢掉粗体、链接与公式
 * （`lib/markdown/rendered-prose.ts`、`prose-markdown.ts`）。用库的真实渲染与真实鼠标拖选，对话与文档预览同一条规则。
 */
const SESSION_ID = 42;
type Surface = "对话" | "文档";

const TABLE = "| 地区 | 收入 | 负责人 |\n|---|---|---|\n| 华东 | 一百万 | 张三 |\n| 华南 | 两百万 | 李四 |";
const LIST = "1. 苹果很甜\n2. 香蕉很软\n3. 橙子很酸";
const CODE_IN_LIST = "- 先执行\n\n  ```bash\n  npm aaa\n  npm bbb\n  ```\n- 收尾工作";
const FORMULA = "质能方程 $$E=mc^2$$ 由爱因斯坦提出。";

/** 名称、源文、拖选的起止文字、期望的摘录（折叠块两个面的取法不同，只看内容齐不齐，期望为 null）。 */
const EXCERPTS: [string, string, string, string, string | null][] = [
  ["段落里几个字", "今天天气很好，我们决定去公园散步。", "我们", "公园", "我们决定去公园"],
  ["粗体、链接、代码各选到一部分", "开头 **粗体内容** 与 [链接文字](https://example.com) 和 `npm run` 结束。", "体内容", "npm", "**体内容** 与 [链接文字](https://example.com) 和 `npm`"],
  ["粗体紧贴中文标点", "第一段说明，包含**加粗（重点）**内容，还有后文。", "说明", "后文", "说明，包含**加粗（重点）**内容，还有后文"],
  ["标识符里的下划线不加反斜杠", "改 user_name_id 这个字段。", "user", "字段", "user_name_id 这个字段"],
  ["会被当成语法的字符要转义", "算式 2 * 3 * 4 的结果。", "2", "结果", "2 \\* 3 \\* 4 的结果"],
  ["标题里几个字", "## 第二季度收入复盘\n\n正文。", "收入", "复盘", "## 收入复盘"],
  ["列表一项里几个字", LIST, "香蕉", "香蕉", "香蕉"],
  ["列表跨两项保留编号", LIST, "香蕉", "很酸", "2. 香蕉很软\n3. 橙子很酸"],
  ["嵌套列表保留层级", "- 父项甲\n  - 子项乙\n  - 子项丙\n- 末项丁", "父项甲", "末项", "- 父项甲\n\n  - 子项乙\n  - 子项丙\n\n- 末项"],
  ["表格一个格子", TABLE, "一百", "一百", "一百"],
  ["表格跨行：列位置不错，没选的列名不补", TABLE, "一百", "华南", "| | | |\n| - | - | - |\n| | 一百万 | 张三 |\n| 华南 | | |"],
  ["表格从列名选起", TABLE, "收入", "一百", "| | 收入 | 负责人 |\n| - | - | - |\n| 华东 | 一百 | |"],
  ["引用里几个字", "> 引用第一句。引用第二句。", "第二", "第二", "第二"],
  ["列表里的代码跨行", CODE_IN_LIST, "执行", "bbb", "执行\n\n```bash\nnpm aaa\nnpm bbb\n```"],
  ["从列表里的代码选到下一项", CODE_IN_LIST, "先执行", "收尾", "- 先执行\n\n  ```bash\n  npm aaa\n  npm bbb\n  ```\n\n- 收尾"],
  ["行内公式所在句的一部分", FORMULA, "方程", "爱因", "方程 $$E=mc^2$$ 由爱因"],
  ["独立成段的公式", "前文在此。\n\n$$\n\\frac{a}{b}=c\n$$\n\n后文在此。", "在此", "后文", "在此。\n\n$$\n\\frac{a}{b}=c\n$$\n\n后文"],
  ["单元格里的公式", "| 名称 | 公式 |\n|---|---|\n| 质能 | $$E=mc^2$$ |\n| 动量 | 略 |", "质能", "动量", "| | |\n| - | - |\n| 质能 | $$E=mc^2$$ |\n| 动量 | |"],
  // 整块选中取源文：带代码块时曾把整段重写一遍，粗体与公式被转义坏。
  ["代码块夹在段落中间", "前文在此。\n\n```ts\nrun();\n```\n\n后文在此。", "在此", "后文", "在此。\n\n```ts\nrun();\n```\n\n后文"],
  ["图表夹在段落中间", "前文在此。\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n后文在此。", "在此", "后文", "在此。\n\n```mermaid\nflowchart LR\nA --> B\n```\n\n后文"],
  ["从列表最后一项拖到下一段：编号留着", `${LIST}\n\n后面的段落`, "橙子", "段落", "3. 橙子很酸\n\n后面的段落"],
  ["从上一段拖到列表第一项", `前面的段落\n\n${LIST}`, "段落", "苹果", "段落\n\n1. 苹果"],
  ["从表格最后一格拖到下一段：列位置留着", "| 甲 | 乙 |\n|---|---|\n| 丙 | 丁丁 |\n\n后面的段落", "丁丁", "后面", "| | |\n| - | - |\n| | 丁丁 |\n\n后面"],
  ["从引用拖到下一段：仍是引用", "> 引用第一句。引用第二句。\n\n后面的段落", "第二", "后面", "> 第二句。\n\n后面"],
  ["任务列表从中间一条选起：勾选留着", "- [x] 完成甲\n- [x] 完成乙\n- [ ] 待办丙", "完成乙", "待办", "- [x] 完成乙\n- [ ] 待办"],
  ["单元格里的 HTML 列表与换行：表格不散架", "| 项 | 内容 |\n|---|---|\n| 甲 | <ul><li>一</li><li>二</li></ul> |\n| 乙 | 丙<br>丁 |", "甲", "丁", "| | |\n| - | - |\n| 甲 | 一<br>二 |\n| 乙 | 丙<br>丁 |"],
  ["脚注角标只留文字", "共有[^1]这些 结束语。\n\n[^1]: 注释一", "共有", "结束", "共有1这些 结束"],
  ["折叠块里的标题与代码", "前段在此\n\n<details open>\n<summary>安装步骤</summary>\n\n说明文字\n\n```bash\nnpm i\n```\n\n</details>\n\n后段在此", "在此", "后段", null],
  ["整块选中、里面有代码：源文一字不动", "- 包含**加粗（重点）**内容，公式 $$a_b*c$$\n\n  ```js\n  run()\n  ```\n- 最后一项", "包含", "最后一项", "- 包含**加粗（重点）**内容，公式 $$a_b*c$$\n\n  ```js\n  run()\n  ```\n- 最后一项"],
];

const scope = (page: Page, surface: Surface): Locator =>
  surface === "对话" ? page.locator('[data-role="assistant"]') : page.locator('[data-slot="markdown-preview"]');

async function open(page: Page, text: string, surface: Surface = "对话") {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await installFakeDesktopHost(page, { platform: "darwin" });
  await stubWorkspaceFiles(page, { files: { "docs/report.md": { size: 80, kind: "markdown" } } });
  await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text, offset: 0, next_offset: null, size: 80 } }));
  await seedState(page.request, SESSION_ID, completedState(1,
    { id: "u-1", parts: [{ type: "text", text: "今天天气很好，我们去公园。", status: "completed" }] },
    [{ type: "text", text: surface === "文档" ? "[打开报告](docs/report.md)" : text, status: "completed", finalReply: true } as TransportMessagePart]));
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
  if (surface === "文档") await page.getByRole("link", { name: "打开报告" }).click();
  await expect(scope(page, surface)).toBeVisible();
  // 代码着色是异步的，词元出现后这一行的元素会被换掉，先等它稳定再拖选。
  if (text.includes("mermaid")) await expect(scope(page, surface).locator('[data-streamdown="mermaid"] [role="img"] > svg')).toBeVisible({ timeout: 20_000 });
  else if (text.includes("```")) {
    // 词元出现后代码块还可能再重绘一次，行元素连续 300ms 不被替换才算稳定。
    const line = scope(page, surface).locator("pre > code > span").last();
    await expect(line.locator("span[style]").first()).toBeVisible();
    await expect.poll(() => line.evaluate((element) => new Promise((settle) => setTimeout(() => settle(element.isConnected), 300)))).toBe(true);
  }
  if (text.includes("$$")) await expect(scope(page, surface).locator(".katex").first()).toBeVisible();
}

const clipboard = (page: Page) => page.evaluate(async () => {
  const [item] = await navigator.clipboard.read();
  const read = async (type: string) => item!.types.includes(type) ? (await item!.getType(type)).text() : null;
  return { text: await read("text/plain"), html: await read("text/html") };
});
const toolbar = (page: Page) => page.locator('[data-slot="selection-toolbar"]');

async function openSelectionMenu(page: Page) {
  const point = await page.evaluate(() => {
    const rect = [...window.getSelection()!.getRangeAt(0).getClientRects()].find((item) => item.width > 4)!;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right", delay: PRESS_MS });
}

/** 三个复制入口各复制一次，返回三份剪贴板内容（浮条、⌘C、右键）。 */
async function copyThreeWays(page: Page) {
  const copied: { text: string | null; html: string | null }[] = [];
  const reset = () => page.evaluate(() => navigator.clipboard.writeText("原有内容"));
  const settled = async () => {
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).not.toBe("原有内容");
    copied.push(await clipboard(page));
  };
  await reset();
  await toolbar(page).getByRole("button", { name: "复制" }).click({ delay: PRESS_MS });
  await settled();
  await reset();
  await page.keyboard.press((await appKeys(page)).editing("mod+c"));
  await settled();
  await reset();
  await openSelectionMenu(page);
  await page.getByRole("menuitem", { name: /^复制\s*(⌘|Ctrl)/ }).click({ delay: PRESS_MS });
  await settled();
  return copied;
}

test.beforeEach(async ({ request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "选中内容" } });
});

for (const surface of ["对话", "文档"] as const) for (const [name, source, from, to, expected] of EXCERPTS) test(`${surface}摘录：${name}`, async ({ page }) => {
  await open(page, source, surface);
  await dragSelect(page, scope(page, surface), from, to);
  await quoteSelection(page);
  const texts = (await sendQuotes(page)).quotes.map((quote) => quote.text);
  if (expected !== null) return expect(texts).toEqual([expected]);
  for (const part of ["安装步骤", "说明文字", "npm i", "后段"]) expect(texts[0]!.split(part)).toHaveLength(2);
});

// 潜在缺陷：公式在页面上有读屏、源文、排版三份文字，复制时连在一起；三个入口取法不同，粘出来的不一样。
for (const [name, source, from, to, text] of [
  ["带格式的文字", "开头 **粗体内容** 与 [链接文字](https://example.com) 结束。", "体内容", "链接", "体内容 与 链接"],
  ["含行内公式", FORMULA, "方程", "爱因", "方程 E=mc^2 由爱因"],
  ["跨段含公式", "前文在此。\n\n$$\na+b\n$$\n\n后文在此。", "前文", "后文", "前文在此。\n\na+b\n\n后文"],
  ["表格跨格", TABLE, "华东", "一百", "华东\t一百"],
  ["可拖出的文件路径与文件链接", "先改 `docs/report.md` 与 [报告文件](docs/report.md) 结束语", "先改", "结束", "先改 docs/report.md 与 报告文件 结束"],
] as const) test(`复制：浮条、⌘C 与右键完全一样（${name}）`, async ({ page }) => {
  await open(page, source);
  await dragSelect(page, scope(page, "对话"), from, to);
  await expect(toolbar(page)).toBeVisible();
  const [bar, key, menu] = await copyThreeWays(page);
  expect(bar!.text).toBe(text);
  expect(bar!.html).not.toBeNull();
  expect(key).toEqual(bar);
  expect(menu).toEqual(bar);
  if (source.includes("$$")) expect(bar!.html!.match(/<math/g)).toHaveLength(1);
});

// 潜在缺陷：选区的一头落在公式中间，只拿到半截公式的排版碎片。公式里按下鼠标起不了选区（浏览器如此），都从旁边的文字拖进去。
for (const [side, from, text, expected] of [
  ["前面", "方程", "方程 E=mc^2", "方程 $$E=mc^2$$"],
  ["后面", "由爱因", "E=mc^2 由", "$$E=mc^2$$ 由"],
] as const) test(`从公式${side}的文字拖到公式中间：复制与摘录都给完整公式`, async ({ page }) => {
  await open(page, FORMULA);
  const [start, end] = await scope(page, "对话").evaluate((root, [from, before]) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode() as Text | null;
    while (node && !node.data.includes(from)) node = walker.nextNode() as Text | null;
    const range = document.createRange();
    range.setStart(node!, node!.data.indexOf(from));
    range.setEnd(node!, node!.data.indexOf(from) + 1);
    const word = range.getBoundingClientRect();
    const letter = root.querySelectorAll(".katex-html .mord")[1]!.getBoundingClientRect();
    return [{ x: before ? word.left + 1 : word.right - 1, y: word.top + word.height / 2 }, { x: letter.left + letter.width / 2, y: letter.top + letter.height / 2 }];
  }, [from, side === "前面"] as const);
  await page.mouse.move(start!.x, start!.y);
  await page.mouse.down();
  await page.mouse.move(end!.x, end!.y, { steps: 8 });
  await page.mouse.up();
  await toolbar(page).getByRole("button", { name: "复制" }).click({ delay: PRESS_MS });
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(text);
  await quoteSelection(page);
  expect((await sendQuotes(page)).quotes[0]!.text).toBe(expected);
});

// 目的：高亮就是会复制、会摘录的那几个字。潜在缺陷：为了盖住行内代码两侧的灰边另外给整块上色，只选几个字也像全选了。
for (const surface of ["对话", "文档"] as const) test(`${surface}：只选行内代码的一部分，高亮不超出选中的字`, async ({ page }) => {
  await open(page, "改完以后用 `npm run report` 重新生成。", surface);
  const code = scope(page, surface).locator('[data-streamdown="inline-code"]');
  const background = () => code.evaluate((element) => [getComputedStyle(element).backgroundColor, getComputedStyle(element, "::selection").backgroundColor]);
  const before = await background();
  await dragSelect(page, scope(page, surface), "npm run", "npm run");
  await expect(toolbar(page)).toBeVisible();
  // 等选区变化引起的界面更新画完（两帧），再看底色有没有被改。
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  expect(await background()).toEqual(before);
  expect(await page.evaluate(() => window.getSelection()!.toString())).toBe("npm run");
});

// 潜在缺陷：浏览器把三击的终点放在公式的第一个字之前，公式没有高亮却被当成选到了，复制多带一个公式。
test("三击选到公式前面的文字：复制与摘录都不带公式", async ({ page }) => {
  await open(page, "甲段开头 $$a+b$$ 完\n\n末段");
  await scope(page, "对话").locator("p").first().click({ clickCount: 3, position: { x: 5, y: 10 } });
  expect((await page.evaluate(() => window.getSelection()!.toString())).trim()).toBe("甲段开头");
  for (const { text, html } of await copyThreeWays(page)) {
    expect(text!.trim()).toBe("甲段开头");
    expect(html).not.toContain("a+b");
  }
  await quoteSelection(page);
  expect((await sendQuotes(page)).quotes[0]!.text).toBe("甲段开头");
});

// 潜在缺陷：预览按几条正则去标记，没想到的写法就露出来。
test("摘录条的首行预览是看得见的文字，不带 Markdown 标记", async ({ page }) => {
  await open(page, "见 *强调* ~~作废~~ `a|b` 与 [维基](https://example.com/A_(B)) 的 $$x_1$$ 结束语。");
  await dragSelect(page, scope(page, "对话"), "见", "结束");
  await quoteSelection(page);
  await expect(page.locator('[data-slot="composer-quotes"] [data-quote-bar]')).toHaveText("“见 强调 作废 a|b 与 维基 的 x_1 结束”");
});

// 潜在缺陷：选中几个字后右键，菜单里有两个「复制」，点到下面那个复制的是整条消息。
test("自己的消息：有选区时「复制」是选中的字，整条叫「复制消息」", async ({ page }) => {
  await open(page, "好的。");
  await dragSelect(page, page.locator('[data-role="user"]'), "我们", "我们");
  await expect(toolbar(page)).toBeVisible();
  await openSelectionMenu(page);
  const items = page.getByRole("menuitem");
  await expect(items.filter({ hasText: /^复制/ })).toHaveText([/^复制(⌘|Ctrl)/, "复制消息"]);
  await items.filter({ hasText: /^复制消息$/ }).click({ delay: PRESS_MS });
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe("今天天气很好，我们去公园。");
});
