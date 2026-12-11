import { expect, test, type Locator, type Page } from "@playwright/test";
import { completedState, seedState } from "./transport-fixtures";
import { appKeys } from "./app-keys";
import { API_ORIGIN } from "./e2e-env";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * Markdown 内容放不下一行时的唯一规则（`styles/markdown.css` 的正文排版规则）：文字折行；折不了的在自己的区域内横向滚动；
 * 任何内容都不撑破容器。这里用同一份极端内容走遍各渲染面，防止某个面或某种元素另写一套。
 */
const URL = `https://example.com/a/very/long/path/${"segment".repeat(14)}`;
const LONG = "averyveryverylongidentifier".repeat(5);
const REPO = (name: string) => `[${name}](https://github.com/x/${name})`;
const SUM = Array.from({ length: 26 }, (_, index) => `x_{${index}} y_{${index}}`).join(" + ");
const row = (cells: string[]) => `| ${cells.join(" | ")} |`;
const table = (header: string[], ...rows: string[][]) => [row(header), row(header.map(() => "---")), ...rows.map(row)].join("\n");

/** 都能折行：任何一处都不该出现横向滚动。 */
const WRAPPING = [
  URL,
  LONG,
  `## 标题 \`${LONG}\``,
  `- 列表 \`${LONG}\``,
  `> 引文 \`${LONG}\``,
  `\`\`\`ts\nconst wide = "${"word ".repeat(40)}END";\n  const indented = "${"x".repeat(200)}";\n\n}\n\`\`\``,
  `- 列表里的代码\n\n  \`\`\`diff\n  - ${"old ".repeat(50)}\n  + new\n  \`\`\``,
  table(["仓库", "类型", "目录", "看点"],
    [REPO("lobe-chat"), "混合", "`features/Conversation/{components,hooks,store,types,index.ts}`", "每个 feature 自带 `index.ts` 出口，外面只从出口拿"],
    [REPO("bulletproof-react"), "教学样板，混合", "`src/{app,components,features,hooks,lib,types,utils}`", "唯一把「feature 之间不许互相 import」写成规则的"]),
  table(["地址", "说明"], [URL, "单元格里的网址"], [LONG, "单元格里的长串"]),
  table(["甲", "乙", "丙", "丁"].map((name) => `这是一个相当长的表头文字说明${name}`), ["1", "2", "3", "4"]),
  `$$\n\\sum_{i=1}^{n} a_i = ${SUM}\n$$`,
].join("\n\n");

/** 折不了：在自己的区域内滚动。 */
const SCROLLING = [
  table(Array.from({ length: 16 }, (_, index) => `列${index}`), Array.from({ length: 16 }, () => "中文内容说明")),
  `$$\n\\frac{${SUM}}{2}\n$$`,
].join("\n\n");

/** `root` 里伸出它左右边缘、又不在横向滚动区内的元素；以及正在横向滚动的区域。 */
async function horizontalOverflow(root: Locator) {
  return root.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    const scrolls = (node: Element) => ["auto", "scroll"].includes(getComputedStyle(node).overflowX);
    const name = (node: Element) => `${node.tagName.toLowerCase()}[${node.getAttribute("data-streamdown") ?? node.className}]`;
    const spilled: string[] = [];
    const scrolling: string[] = [];
    for (const node of element.querySelectorAll("*")) {
      // KaTeX 给读屏的 MathML 视觉上隐藏；悬停才出现的按钮组有自己的位置。
      if (node.closest(".katex-mathml, [data-reveal]")) continue;
      if (scrolls(node) && node.scrollWidth > node.clientWidth + 1) scrolling.push(name(node));
      let ancestor = node.parentElement;
      while (ancestor && ancestor !== element && !scrolls(ancestor)) ancestor = ancestor.parentElement;
      if (ancestor && ancestor !== element) continue;
      const box = node.getBoundingClientRect();
      if (box.width > 0 && (box.right > bounds.right + 1 || box.left < bounds.left - 1)) spilled.push(name(node));
    }
    return { spilled: [...new Set(spilled)], scrolling };
  });
}

async function seed(page: Page, request: Parameters<typeof seedState>[0], user: string, reply: string) {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 100, title: "溢出" } });
  await seedState(request, 100, completedState(70, {
    id: "overflow-user",
    parts: [{ type: "text", text: user, status: "completed" }],
  }, [{ type: "text", text: reply, status: "completed" }]));
  await page.goto("/sessions/100");
}

/** 各渲染面：给出同一份内容，返回它的 Markdown 根节点。 */
const SURFACES: Record<string, (page: Page, request: Parameters<typeof seedState>[0], text: string) => Promise<Locator>> = {
  回复: async (page, request, text) => {
    await seed(page, request, "问", text);
    return page.locator('[data-role="assistant"] .aui-md');
  },
  用户气泡: async (page, request, text) => {
    await seed(page, request, text, "答");
    const bubble = page.locator('[data-slot="user-message-bubble"]');
    await expect(bubble.locator(".aui-md")).toBeVisible();
    // 内容矮时没有「显示全部」。
    const expand = bubble.getByRole("button", { name: "显示全部" });
    if (await expand.isVisible()) await expand.click();
    // 气泡不超过它所在列；列由外层限制成对话栏的一部分。
    await expect.poll(() => bubble.evaluate((element) => element.getBoundingClientRect().width - element.parentElement!.getBoundingClientRect().width)).toBeLessThanOrEqual(0.5);
    return bubble.locator(".aui-md");
  },
  文档预览: async (page, request, text) => {
    await stubWorkspaceFiles(page, { files: { "report.md": { size: text.length, kind: "markdown" } } });
    await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text, offset: 0, next_offset: null, size: text.length, version: "v1" } }));
    await seed(page, request, "问", "[报告](report.md)");
    await page.locator('[data-role="assistant"]').getByRole("link", { name: "报告" }).click();
    return page.locator('[data-slot="markdown-preview"] .aui-md');
  },
};

for (const width of [1960, 1000]) {
  for (const [surface, open] of Object.entries(SURFACES)) {
    test(`${surface}（窗口 ${width}）：能折的都折行，不滚动也不撑破`, async ({ page, request }) => {
      await page.setViewportSize({ width, height: 1200 });
      const root = await open(page, request, WRAPPING);
      await expect(root.locator(".katex-display")).toBeVisible();
      await expect.poll(() => horizontalOverflow(root)).toEqual({ spilled: [], scrolling: [] });
    });

    test(`${surface}（窗口 ${width}）：折不了的只在自己的区域内滚动`, async ({ page, request }) => {
      await page.setViewportSize({ width, height: 1200 });
      const root = await open(page, request, SCROLLING);
      await expect(root.locator(".katex-display")).toBeVisible();
      await expect.poll(async () => (await horizontalOverflow(root)).spilled).toEqual([]);
      expect((await horizontalOverflow(root)).scrolling).toHaveLength(2);
    });
  }
}

// 目的：库的表格全屏层在 `.aui-md` 之外，折行规则也要作用到那里；潜在缺陷：规则只写在正文根节点下，全屏里链接被压碎、表格照旧横滚。
test("表格全屏：单元格同样折行，不横向滚动", async ({ page, request }) => {
  await page.setViewportSize({ width: 1000, height: 900 });
  await seed(page, request, "问", table(["地址", "说明", "代码"], [URL, "说明", `\`${LONG}\``]));
  const wrapper = page.locator('[data-role="assistant"] [data-streamdown="table-wrapper"]');
  await wrapper.hover();
  await wrapper.getByRole("button", { name: "View fullscreen" }).click();
  const fullscreen = page.locator('[data-streamdown="table-fullscreen"]');
  await expect(fullscreen).toBeVisible();
  expect(await horizontalOverflow(fullscreen)).toEqual({ spilled: [], scrolling: [] });
});

// 目的：折下来的代码与代码起点对齐、不落到行号下面，复制的仍是原来的一行；潜在缺陷：续行顶到行号列，读起来像新的一行。
test("代码块折行：续行对齐代码起点，复制内容不变", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const line = `const wide = "${"word ".repeat(40)}END";`;
  await seed(page, request, "问", `\`\`\`ts\n${line}\nshort();\n\`\`\``);
  const block = page.locator("[data-conversation-code-block]");
  // 着色语法加载完会换掉行元素，量到一半的结果不算，等到稳定为止。
  const lineStarts = () => block.locator("pre > code > span").first().evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const lefts = [...range.getClientRects()].filter((rect) => rect.width > 0);
    const byLine = new Map<number, number>();
    for (const rect of lefts) byLine.set(Math.round(rect.bottom), Math.min(byLine.get(Math.round(rect.bottom)) ?? Infinity, rect.left));
    return [...byLine.values()];
  });
  await expect(async () => {
    const starts = await lineStarts();
    expect(starts.length).toBeGreaterThan(1);
    for (const left of starts) expect(Math.abs(left - starts[0])).toBeLessThan(1);
  }).toPass();
  await block.hover();
  await block.getByRole("button", { name: "复制代码" }).click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain(line);
});

// 目的：行号对着这一行的开头；潜在缺陷：以长串开头的行整行换到行号下面，四位行号自己折成两行，空行塌掉，没有行号时仍让位。
test("代码行号：长串开头的行、四位行号与空行都与代码同一行", async ({ page, request }) => {
  const code = [`${"A".repeat(300)}`, "", "short", `  ${"b".repeat(300)}`];
  await seed(page, request, "问", [
    ["```text startLine=999", ...code, "```"].join("\n"),
    ["```text noLineNumbers", "x ".repeat(120), "```"].join("\n"),
  ].join("\n\n"));
  const blocks = page.locator("[data-conversation-code-block]");
  await expect(blocks).toHaveCount(2);
  await expect(blocks.first().locator("pre > code > span")).toHaveCount(4);
  const measure = () => blocks.first().locator("pre > code > span").evaluateAll((elements) => elements.map((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = element.getBoundingClientRect();
    const first = [...range.getClientRects()].find((rect) => rect.width > 0);
    return { height: box.height, lead: first ? first.top - box.top : 0 };
  }));
  await expect(async () => {
    const lines = await measure();
    expect(lines).toHaveLength(4);
    for (const line of lines) expect(line.lead).toBeLessThan(6);
    expect(lines[1].height).toBeGreaterThan(18);
    expect(Math.abs(lines[1].height - lines[2].height)).toBeLessThan(1);
  }).toPass();
  await expect(blocks.last().locator("pre > code > span").first()).toHaveCSS("padding-left", "0px");
});

// 目的：列宽下限按内容算；潜在缺陷：写定值时短列多的小表无故横滚，没有下限时英文单词被长文本列挤得从中间断开。
test("表格列宽：短列多的小表不滚动，与长文本同表的英文单词不拆开", async ({ page, request }) => {
  // 看的是列宽分配，不是窄列：默认窗口里会话侧栏固定后内容列只剩约 620px。
  await page.setViewportSize({ width: 1600, height: 900 });
  const months = ["项", ...Array.from({ length: 12 }, (_, index) => `${index + 1}月`)];
  const prose = "这一列是比较长的说明文字，会把短列往两边挤，".repeat(3);
  await seed(page, request, "问", [
    table(months, months.map((_, index) => String(index * 7))),
    table(["日期", "状态", "负责人", "说明", "影响"], ["2026-12-01", "in_progress", "Alexander", prose, prose]),
  ].join("\n\n"));
  const reply = page.locator('[data-role="assistant"] .aui-md');
  await expect(reply.locator('[data-streamdown="table"]')).toHaveCount(2);
  expect(await horizontalOverflow(reply)).toEqual({ spilled: [], scrolling: [] });
  for (const word of ["2026-12-01", "in_progress", "Alexander"]) {
    const lines = await reply.getByText(word, { exact: true }).evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return new Set([...range.getClientRects()].map((rect) => Math.round(rect.bottom))).size;
    });
    expect(lines, word).toBe(1);
  }
});

// 目的：编号始终看得见、不压住公式；潜在缺陷：编号绝对定位不占位置，窄气泡里压在公式上，公式要滚动时落到裁切区之外。
test("公式编号：气泡里不压住公式，公式要滚动时仍看得见", async ({ page, request }) => {
  await seed(page, request, "$$\nE = mc^2 \\tag{1}\n$$", `$$\n\\frac{${SUM}}{2} \\tag{2}\n$$`);
  const geometry = (root: Locator) => root.locator(".katex-display").evaluate((element) => {
    const box = element.getBoundingClientRect();
    const tag = element.querySelector(".katex-html > .tag")!.getBoundingClientRect();
    const overlaps = [...element.querySelectorAll(".katex-html > .base")].map((base) => base.getBoundingClientRect())
      .some((base) => base.right > tag.left + 1 && base.left < tag.right - 1 && base.bottom > tag.top + 1 && base.top < tag.bottom - 1);
    return { visible: tag.top >= box.top - 1 && tag.bottom <= box.bottom + 1 && tag.right <= box.right + 1, overlaps };
  });
  expect(await geometry(page.locator('[data-slot="user-message-bubble"]'))).toEqual({ visible: true, overlaps: false });
  expect(await geometry(page.locator('[data-role="assistant"]'))).toEqual({ visible: true, overlaps: false });
});

// 目的：行内公式比一行还长时在自己的区域内滚动，短的仍与文字同一基线；潜在缺陷：长分式伸出容器、没有任何办法看到后半截。
test("行内公式：过长的不撑破容器，短的与文字对齐", async ({ page, request }) => {
  await seed(page, request, "问", `文字 $$\\frac{${SUM}}{2}$$ 文字\n\n文字 $$x_{1}^{2}$$ 文字`);
  const reply = page.locator('[data-role="assistant"] .aui-md');
  await expect(reply.locator(".katex")).toHaveCount(2);
  const overflow = await horizontalOverflow(reply);
  expect(overflow.spilled).toEqual([]);
  expect(overflow.scrolling).toHaveLength(1);
  // 放得下的公式一点都不能算溢出，否则常显滚动条的系统上会露出滚动条。
  expect(await reply.locator(".katex").last().evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  // 基线偏移：在公式前后各插一个零高的行内块，量它与公式里字母基线的距离。
  const shift = await reply.locator("p", { has: page.locator(".katex") }).last().evaluate((paragraph) => {
    const mark = () => Object.assign(document.createElement("span"), { style: "display:inline-block;width:1px;height:0" });
    const outside = mark();
    const inside = mark();
    paragraph.prepend(outside);
    paragraph.querySelector(".katex .base .mord")!.prepend(inside);
    return Math.abs(outside.getBoundingClientRect().bottom - inside.getBoundingClientRect().bottom);
  });
  expect(shift).toBeLessThan(1);
});

// 目的：拖选表格复制出的纯文本仍用制表符分列；潜在缺陷：单元格内容那一层是块级时，每个单元格各占一行，贴出去丢掉列结构。
test("拖选表格复制：单元格之间是制表符", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await seed(page, request, "问", table(["甲", "乙", "丙"], ["a1", "b1", "c1"], ["a2", "b2", "c2"]));
  await page.locator('[data-role="assistant"] tbody').evaluate((body) => getSelection()!.selectAllChildren(body));
  await page.keyboard.press((await appKeys(page)).editing("mod+c"));
  await expect.poll(async () => (await page.evaluate(() => navigator.clipboard.readText())).trim()).toBe("a1\tb1\tc1\na2\tb2\tc2");
});

// 目的：自动编号每篇从 (1) 起；潜在缺陷：计数挂在整页上，后一条消息接着前一条编号，与正文里写的「式 (1)」对不上。
test("公式自动编号：每条消息各自从 1 起", async ({ page, request }) => {
  const align = "$$\n\\begin{align} a &= b \\\\ c &= d \\end{align}\n$$";
  await seed(page, request, align, align);
  for (const root of [page.locator('[data-slot="user-message-bubble"] .aui-md'), page.locator('[data-role="assistant"] .aui-md')]) {
    await expect(root.locator(".eqn-num")).toHaveCount(2);
    await expect(root).toHaveCSS("counter-reset", "katexEqnNo 0 mmlEqnNo 0");
  }
});

// 目的：公式的样式表与生成公式的库是同一个版本；潜在缺陷：类名对不上，上下标不缩小、编号不靠右，界面不报任何错。
test("公式样式生效：下标缩小，编号靠右", async ({ page, request }) => {
  await seed(page, request, "问", "$$\nx_{10} = 1 \\tag{1}\n$$");
  const display = page.locator(".aui-md .katex-display").last();
  const sizes = await display.evaluate((element) => ({
    base: parseFloat(getComputedStyle(element.querySelector(".katex")!).fontSize),
    subscript: parseFloat(getComputedStyle(element.querySelector(".msupsub .mtight")!).fontSize),
    tagGap: element.getBoundingClientRect().right - element.querySelector(".tag, .katex-tag")!.getBoundingClientRect().right,
  }));
  expect(sizes.subscript).toBeLessThan(sizes.base * 0.8);
  expect(Math.abs(sizes.tagGap)).toBeLessThan(4);
});
