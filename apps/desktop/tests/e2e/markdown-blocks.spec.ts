import { expect, test, type Locator } from "@playwright/test";
import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN } from "./e2e-env";

/*
 * styles/markdown.css 覆盖 Streamdown 自带的块级外观：表格无外框、按钮悬停才出现。
 * 表格按钮行没有 data-streamdown 标记，只能按结构定位，这里守护 Streamdown
 * 升级后结构变化导致覆盖静默失效。Mermaid 图表包装层与缩放控件同理。
 * 代码块按渲染面分两种：对话里的由应用自己画（conversation-code-block.tsx），文档类渲染面用库默认的。
 */
const markdown = [
  "| 能力 | API |",
  "| --- | --- |",
  "| 出网围栏 | WFP |",
  "| 防提权 | CreateRestrictedToken |",
  "",
  "```python",
  "print(1)",
  "```",
  "",
  "```md",
  "# 标题",
  "*强调*",
  "```",
  "",
  "```mermaid",
  "sequenceDiagram",
  "    participant P as 规划(planner)",
  "    participant C as 实现(coder)",
  "    participant R as 评审(reviewer)",
  "    P->>C: ready + 6 段式计划",
  "    C->>R: done + 产出文件",
  "    R-->>P: pass",
  "```",
].join("\n");

const style = (locator: Locator, property: "opacity" | "borderTopWidth" | "paddingTop") =>
  locator.evaluate((element, key) => getComputedStyle(element)[key], property);

test.beforeEach(async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 100, title: "Markdown 块" } });
  await seedState(request, 100, completedState(70, {
    id: "markdown-user",
    parts: [{ type: "text", text: "给个表格", status: "completed" }],
  }, [{ type: "text", text: markdown, status: "completed" }]));
  await page.goto("/sessions/100");
});

test("表格去掉外框，按钮悬停才出现且可进入全屏", async ({ page }) => {
  const wrapper = page.locator('.aui-md [data-streamdown="table-wrapper"]').last();
  const actions = wrapper.locator("> div:first-child:not(:last-child)");
  await expect(wrapper.locator('[data-streamdown="table"]')).toBeVisible();
  expect(await style(wrapper, "borderTopWidth")).toBe("0px");
  expect(await style(wrapper, "paddingTop")).toBe("0px");
  expect(await style(wrapper.locator("> div:last-child"), "borderTopWidth")).toBe("1px");
  await page.mouse.move(0, 0);
  await expect.poll(() => style(actions, "opacity")).toBe("0");

  await wrapper.hover();
  await expect.poll(() => style(actions, "opacity")).toBe("1");
  await wrapper.getByRole("button", { name: "View fullscreen" }).click();
  const surface = page.locator('[data-streamdown="table-fullscreen"]');
  await expect(surface).toBeVisible();
  await surface.getByRole("button", { name: "Exit fullscreen" }).click();
  await expect(surface).toBeHidden();
});

// 目的：对话里的表格不限高，整张按原高度铺开。潜在缺陷：沿用库的 300px 默认限高，长表格退化成表内滚动、行被切一半，
// 虚拟列表的估高（按行数算）和实测也差出一大截。高度上限只在渲染面声明一处（markdown-surface.tsx），这里守它生效。
test("对话里的表格不限高：整张铺开，表内不再纵向滚动", async ({ page, request }) => {
  const rows = Array.from({ length: 30 }, (_, index) => `| 第 ${index + 1} 行 | 说明文字 |`);
  const table = ["| 名称 | 说明 |", "| --- | --- |", ...rows].join("\n");
  await seedState(request, 100, completedState(70, {
    id: "markdown-user",
    parts: [{ type: "text", text: "给个长表格", status: "completed" }],
  }, [{ type: "text", text: table, status: "completed" }]));
  await page.reload();

  const scroller = page.locator('.aui-md [data-streamdown="table-wrapper"] > div:last-child').last();
  await expect(scroller.locator('[data-streamdown="table"]')).toBeVisible();
  await expect(scroller).toHaveCSS("max-height", "none");
  // 表头 + 30 行，行高约 39px：放宽到 900 只为排除「被裁在一屏之内」，不钉死行高。
  expect((await scroller.boundingBox())!.height).toBeGreaterThan(900);
  expect(await scroller.locator('[data-streamdown="table-row"]').count()).toBeGreaterThanOrEqual(30);
  // 表内不再有纵向滚动：内容高度等于可视高度。
  expect(await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(0);
});

// 目的：吸底的输入框盖住滚到它下面的消息内容；潜在缺陷：表格的悬浮按钮（以及 Streamdown、xterm 自带的正层级）
// 压过输入框露在上面。层级档位与「内容区隔离」的规则在 globals.css。
test("表格滚到输入框下面时，悬浮按钮被输入框盖住", async ({ page, request }) => {
  const table = ["| 能力 | API |", "| --- | --- |", "| 出网围栏 | WFP |", "| 防提权 | CreateRestrictedToken |"].join("\n");
  // 表格前后都垫段落：前面的让表格能被滚到输入框的位置，后面的让对话够长、能滚动。
  const filler = Array.from({ length: 20 }, (_, index) => `第 ${index + 1} 段说明文字。`).join("\n\n");
  await seedState(request, 100, completedState(70, {
    id: "markdown-user",
    parts: [{ type: "text", text: "给个表格", status: "completed" }],
  }, [{ type: "text", text: `${filler}\n\n${table}\n\n${filler}`, status: "completed" }]));
  await page.reload();
  const wrapper = page.locator('.aui-md [data-streamdown="table-wrapper"]').last();
  const actions = wrapper.locator("> div:first-child:not(:last-child)");
  const footer = page.locator('[data-slot="thread-footer"]');
  await expect(wrapper.locator('[data-streamdown="table"]')).toBeAttached();
  await expect(footer).toBeVisible();

  // 表格顶端停在页脚上沿之上 12px：表格只露出一条，按钮行的大半落进页脚。虚拟列表会修正行高，滚到位为止。
  const gap = () => wrapper.evaluate((element) => {
    const footer = document.querySelector('[data-slot="thread-footer"]')!;
    // 从页脚往上找对话视口：表格自己也有横向滚动容器，从表格往上找会先撞到它。
    let viewport = footer.parentElement!;
    while (getComputedStyle(viewport).overflowY !== "auto") viewport = viewport.parentElement!;
    const delta = element.getBoundingClientRect().top - (footer.getBoundingClientRect().top - 12);
    viewport.scrollTop += delta;
    return Math.abs(delta);
  });
  await expect.poll(gap).toBeLessThan(1);

  const footerTop = (await footer.boundingBox())!.y;
  const tableBox = (await wrapper.boundingBox())!;
  await page.mouse.move(tableBox.x + tableBox.width / 2, footerTop - 6);
  await expect.poll(() => style(actions, "opacity")).toBe("1");

  const hit = await actions.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const footer = document.querySelector('[data-slot="thread-footer"]')!;
    const y = footer.getBoundingClientRect().top + 4;
    const top = document.elementFromPoint(rect.left + rect.width / 2, y)!;
    return { overlap: rect.bottom - y, onActions: element.contains(top), inFooter: footer.contains(top) };
  });
  expect(hit.overlap).toBeGreaterThan(8);
  expect(hit).toMatchObject({ onActions: false, inFooter: true });
});

// 目的：对话里代码块的操作条（复制、下载、全屏）悬停才出现，语言名平时在右上角、悬停时让位给它；
// 潜在缺陷：按钮常显压住代码，或语言名与按钮叠在一起。显隐规则在 globals.css 一处，这里守的是对话代码块接上了它。
test("对话里的代码块：操作条悬停才出现，语言名同时让位", async ({ page }) => {
  const block = page.locator("[data-conversation-code-block]").last();
  const toolbar = block.locator("[data-conversation-code-block-toolbar]");
  const label = block.locator("[data-reveal-conceal]");
  await expect(block).toBeVisible();
  // 没有标题行：语言名是角标，库自带的操作条关掉。
  await expect(block.locator('[data-streamdown="code-block-header"]')).toBeHidden();
  await expect(block.locator('[data-streamdown="code-block-actions"]')).toHaveCount(0);
  await expect(label).toHaveText("md");
  await page.mouse.move(0, 0);
  await expect.poll(() => style(toolbar, "opacity")).toBe("0");
  await expect(label).toBeVisible();
  await block.hover();
  await expect.poll(() => style(toolbar, "opacity")).toBe("1");
  await expect(label).toBeHidden();
  for (const name of ["复制代码", "下载代码", "全屏查看"]) await expect(toolbar.getByRole("button", { name })).toBeVisible();
});

// 潜在缺陷：点过「复制」后操作条一直显示（点过的按钮留着焦点）。键盘聚焦进来时照常显示，所以只用鼠标点。
test("对话里的代码块：点过按钮再移开就隐藏", async ({ page }) => {
  const block = page.locator("[data-conversation-code-block]").last();
  const toolbar = block.locator("[data-conversation-code-block-toolbar]");
  await block.hover();
  await toolbar.getByRole("button", { name: "复制代码" }).click();
  await page.mouse.move(0, 0);
  await expect.poll(() => style(toolbar, "opacity")).toBe("0");
});

const fence = (language: string, lines: string[]) => ["```" + language, ...lines, "```"].join("\n");

// 目的：对话里的代码块不限高，长行不折、放不下时横向滚动并在右缘渐隐；潜在缺陷：沿用库的 400px 限高，长行被折断，
// 或渐隐条在不溢出、滚到头时仍然盖着内容。
test("对话里的代码块不限高；长行不折，放不下时右缘渐隐、滚到头消失", async ({ page, request }) => {
  const lines = Array.from({ length: 30 }, (_, index) => `const step${index} = ${index};`);
  const text = [
    fence("ts", lines),
    fence("", [`const wide = "${"x".repeat(160)}";`]),
    fence("text", ["说明文字，不显示语言名", "第二行"]),
  ].join("\n\n");
  await seedState(request, 100, completedState(70, {
    id: "markdown-user",
    parts: [{ type: "text", text: "看代码", status: "completed" }],
  }, [{ type: "text", text, status: "completed" }]));
  await page.reload();
  const blocks = page.locator("[data-conversation-code-block]");
  await blocks.first().scrollIntoViewIfNeeded();
  const body = (index: number) => blocks.nth(index).locator('[data-streamdown="code-block-body"]');
  const fade = (index: number) => blocks.nth(index).locator("[data-conversation-code-block-end-fade]");

  await expect(blocks).toHaveCount(3);
  await expect(blocks.last().locator("[data-reveal-conceal]")).toHaveCount(0);
  await expect(body(0)).toHaveCSS("max-height", "none");
  expect((await body(0).boundingBox())!.height).toBeGreaterThan(400);
  await expect.poll(() => style(fade(0), "opacity")).toBe("0");

  await expect(blocks.nth(1).locator("pre")).toHaveCSS("white-space", "pre");
  const overflow = await body(1).evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(overflow).toBeGreaterThan(100);
  await expect.poll(() => style(fade(1), "opacity")).toBe("1");
  await body(1).evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  await expect.poll(() => style(fade(1), "opacity")).toBe("0");
});

// 目的：只有消息区的代码块按对话排；输入框上方的摘录条画在同一个线程子树里，仍是文档类渲染面（库默认的代码块）。
// 潜在缺陷：改按 DOM 祖先判断对话，摘录条里的代码块跟着变成对话的样子、冒出全屏按钮。
test("只有消息区的代码块按对话排：输入框上方摘录条里的仍是默认代码块", async ({ page }) => {
  const reply = page.locator('[data-role="assistant"] .aui-md');
  await expect(reply).toHaveAttribute("data-markdown-surface", "conversation");
  await expect(reply.locator("[data-conversation-code-block]")).toHaveCount(2);

  const input = page.getByLabel("消息输入", { exact: true });
  await input.click();
  await input.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.setData("text/plain", '<quote text="看这段：&#10;&#10;&#96;&#96;&#96;ts&#10;const a = 1;&#10;&#96;&#96;&#96;" />');
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  });
  const bar = page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
  await expect(bar).toHaveCount(1);
  await bar.getByRole("button", { name: /^查看摘录/ }).click();
  const quoted = page.getByRole("dialog").locator(".aui-md");
  await expect(quoted.locator('[data-streamdown="code-block"]')).toBeVisible();
  await expect(quoted).not.toHaveAttribute("data-markdown-surface", /.+/);
  await expect(quoted.locator("[data-conversation-code-block]")).toHaveCount(0);
  await expect(quoted.locator('[data-streamdown="code-block-header"]')).toBeVisible();
  await expect(quoted.locator('[data-streamdown="code-block-body"]')).toHaveCSS("max-height", "400px");
  await expect(quoted.getByRole("button", { name: "Copy Code" })).toHaveCount(1);
});

test("Mermaid 按原始宽度显示，缩放控件悬停才出现", async ({ page }) => {
  // 窄窗口下对话列让给侧栏后放不下原始宽度，图表收进列内是预期行为。
  await page.setViewportSize({ width: 1600, height: 900 });
  const block = page.locator('.aui-md [data-streamdown="mermaid-block"]').last();
  const svg = block.locator('[aria-label="Mermaid chart"] > svg');
  const zoom = block.getByRole("button", { name: "Zoom in" }).locator("..");
  await expect(svg).toBeVisible();
  // 原始宽度取 viewBox：列够宽时图表按它显示（既不回落到 300px 默认宽度，也不被缩两次）。
  const { width, natural } = await svg.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    natural: Number.parseFloat(element.getAttribute("viewBox")!.split(/\s+/)[2]),
  }));
  expect(natural).toBeGreaterThan(300);
  expect(Math.abs(width - natural)).toBeLessThan(2);
  await page.mouse.move(0, 0);
  await expect.poll(() => style(zoom, "opacity")).toBe("0");
  await block.hover();
  await expect.poll(() => style(zoom, "opacity")).toBe("1");
});

// 目的：列放不下宽图表时等比收进列内，高图表按原高度显示；潜在缺陷：图表的包装层与 Streamdown 的平移缩放容器各缩一次，
// 宽图表缩得比列窄；容器自带的 70vh 限高把高图表缩成一小条。
test("Mermaid 宽图表收进列内，高图表按原高度显示", async ({ page, request }) => {
  const text = [
    ["```mermaid", "flowchart LR", "    A[规划] --> B[实现] --> C[评审] --> D[交付] --> E[发布] --> F[复盘] --> G[归档] --> H[结项]", "```"].join("\n"),
    ["```mermaid", "flowchart TB", "    A[规划] --> B[实现] --> C[评审] --> D[交付] --> E[发布] --> F[复盘] --> G[归档] --> H[结项] --> I[再规划] --> J[再实现] --> K[再评审]", "```"].join("\n"),
  ].join("\n\n");
  await seedState(request, 100, completedState(70, {
    id: "markdown-user",
    parts: [{ type: "text", text: "看图", status: "completed" }],
  }, [{ type: "text", text, status: "completed" }]));
  await page.reload();
  const blocks = page.locator('.aui-md [data-streamdown="mermaid-block"]');
  const measure = async (index: number) => {
    await blocks.nth(index).scrollIntoViewIfNeeded();
    const svg = blocks.nth(index).locator('[aria-label="Mermaid chart"] > svg');
    await expect(svg).toBeVisible({ timeout: 15000 });
    return svg.evaluate((element) => {
      const { width, height } = element.getBoundingClientRect();
      const [naturalWidth, naturalHeight] = (element.getAttribute("viewBox")!.match(/[\d.]+/g) ?? []).slice(2).map(Number);
      return { width, height, naturalWidth, naturalHeight, column: element.closest('[data-streamdown="mermaid"]')!.firstElementChild!.clientWidth };
    });
  };

  // 收缩靠变换完成，带一段过渡动画：等显示尺寸落定再断言。
  await expect.poll(async () => Math.abs((await measure(0)).width - (await measure(0)).column)).toBeLessThan(2);
  const wide = await measure(0);
  expect(wide.naturalWidth).toBeGreaterThan(wide.column);

  await expect.poll(async () => Math.abs((await measure(1)).height - (await measure(1)).naturalHeight)).toBeLessThan(2);
  const tall = await measure(1);
  expect(tall.naturalHeight).toBeGreaterThan(page.viewportSize()!.height * 0.7);
});

// 目的：链接与正文可辨，行内代码保持字面样式、悬停才提示可打开；潜在缺陷：链接与正文同色、路径抢正文注意力、脚注点不动。
for (const scheme of ["light", "dark"] as const) {
  test(`${scheme}：链接用链接色，可点路径悬停才提示，脚注可来回跳转，任务列表与按键样式`, async ({ page, request }) => {
    await page.emulateMedia({ colorScheme: scheme });
    const text = [
      "正文，[文件](README.md#L3)、[网页](https://example.com) 与 `src/app.ts:42`、`plain()`。",
      "脚注引用[^1]。",
      "- [x] 已完成",
      "<kbd>Cmd</kbd>",
      "[^1]: 脚注内容",
    ].join("\n\n");
    await seedState(request, 100, completedState(70, {
      id: "markdown-user",
      parts: [{ type: "text", text: "看链接", status: "completed" }],
    }, [{ type: "text", text, status: "completed" }]));
    await page.reload();
    const answer = page.locator(".aui-md").last();
    const color = (locator: Locator) => locator.evaluate((element) => getComputedStyle(element).color);
    const body = await color(answer.locator("p").first());
    for (const name of ["文件", "网页"]) expect(await color(answer.getByRole("link", { name }))).not.toBe(body);

    const pathCode = answer.locator('[data-slot="workspace-code-link"] code');
    const plainCode = answer.locator("code", { hasText: "plain()" });
    expect(await color(pathCode)).toBe(await color(plainCode));
    await expect(pathCode).toHaveCSS("text-decoration-line", "none");
    await pathCode.hover();
    await expect(pathCode).toHaveCSS("text-decoration-line", "underline");

    await expect(answer.locator('li:has(> input[type="checkbox"])')).toHaveCSS("list-style-type", "none");
    await expect(answer.locator("kbd")).toHaveCSS("border-bottom-width", "2px");

    const reference = answer.locator("sup a");
    await expect(reference).toHaveAttribute("data-streamdown", "link");
    // 引用与返回两个方向的目标都在同一篇里（清洗不改坏 id），点击只在原文里滚动、不改路由。
    for (const link of [reference, answer.locator("[data-footnote-backref]")]) {
      const id = decodeURIComponent((await link.getAttribute("href"))!.slice(1));
      expect(await answer.evaluate((element, target) => element.querySelector(`#${CSS.escape(target)}`) !== null, id)).toBe(true);
    }
    await reference.click();
    await expect(answer.locator("[data-footnote-backref]")).toBeInViewport();
    await expect(page).toHaveURL(/\/sessions\/100$/);
  });
}

// 目的：可点的行内代码与文字一样在行尾折行；潜在缺陷：包装成整块（按钮、inline-flex），长路径整块挤到下一行、把正文
// 截断，按钮里的文字还居中；没有断点的长路径撑出列宽。路径写错也照样识别成可点，所以与文件是否存在无关。
test("可点的行内代码在行尾折行、左对齐，不截断正文、不撑出列宽；键盘可以打开", async ({ page, request }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const text = [
    "正文开头的一段文字 `node_modules/@assistant-ui/react/dist/primitives/thread/topAnchor/mountTopAnchorReserve.js`，后面的文字。",
    "查找文件 `a-really-long-generated-file-name-used-only-to-check-inline-wrapping-of-mentions.ts` 之后的文字。",
    "没有断点 `src/averyveryverylongdirectorynamewithoutanybreakopportunityatallxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/file.ts` 的路径。",
  ].join("\n\n");
  await seedState(request, 100, completedState(70, {
    id: "markdown-user",
    parts: [{ type: "text", text: "长路径", status: "completed" }],
  }, [{ type: "text", text, status: "completed" }]));
  await page.reload();
  const answer = page.locator(".aui-md").last();
  const codes = answer.locator('[data-slot="workspace-code-link"] code, [data-slot="workspace-file-mention"] code');
  await expect(codes).toHaveCount(3);
  // 有断点（连字符）的两个在原行就开始折；没有断点的按排版规则整体换到下一行，那里放不下才在词内断开。
  for (const [index, code] of (await codes.all()).entries()) {
    const breakable = index < 2;
    const shape = await code.evaluate((element) => {
      const paragraph = element.closest("p")!;
      const lead = document.createRange();
      lead.setStart(paragraph.firstChild!, 0);
      lead.setEnd(paragraph.firstChild!, 1);
      const rects = [...element.getClientRects()];
      const box = paragraph.getBoundingClientRect();
      return {
        lines: rects.length,
        // 第一段与段首文字同一行（没有被整块挤到下一行）。
        sameLineAsLead: Math.abs(rects[0].bottom - lead.getBoundingClientRect().bottom) < 6,
        // 折下来的部分从段落左边起（没有居中）。
        continuationIndent: rects[1].left - box.left,
        overflow: Math.max(...rects.map((rect) => rect.right)) - box.right,
      };
    });
    expect(shape.lines).toBeGreaterThan(1);
    expect(shape.sameLineAsLead).toBe(breakable);
    expect(shape.continuationIndent).toBeLessThan(2);
    expect(shape.overflow).toBeLessThan(1);
  }

  const pathLink = answer.getByRole("button", { name: /mountTopAnchorReserve\.js/ });
  await pathLink.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("complementary", { name: "右侧面板" })).toBeVisible();
});

// 目的：代码块用全应用唯一的着色服务（GitHub 浅色 / 深色），深色只靠 CSS 切换；潜在缺陷：换插件后不着色或深色不生效。
test("代码块按 GitHub 主题着色，深色模式切到深色配色", async ({ page }) => {
  const token = page.locator('.aui-md [data-streamdown="code-block-body"] span').filter({ hasText: /^print$/ }).first();
  await expect(token).toBeVisible();
  const light = await token.evaluate((element) => getComputedStyle(element).color);
  const darkVar = await token.evaluate((element) => element.style.getPropertyValue("--shiki-dark"));
  expect(light).not.toBe(await page.locator(".aui-md p").first().evaluate((element) => getComputedStyle(element).color));
  expect(darkVar).toMatch(/^#/);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect.poll(() => token.evaluate((element) => getComputedStyle(element).color)).not.toBe(light);
});

// 目的：代码块里的标题加粗、强调倾斜，与编辑器一致；潜在缺陷：字形只以 CSS 变量给出，代码块里没人接。
test("代码块显示语法的字形，深色下保持", async ({ page }) => {
  const body = page.locator('.aui-md [data-streamdown="code-block-body"]');
  const heading = body.locator("span[style]").filter({ hasText: /^# 标题$/ });
  const emphasis = body.locator("span[style]").filter({ hasText: /^\*强调\*$/ });
  await expect(heading).toHaveCSS("font-weight", "700");
  await expect(emphasis).toHaveCSS("font-style", "italic");
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await expect(heading).toHaveCSS("font-weight", "700");
  await expect(emphasis).toHaveCSS("font-style", "italic");
});

// 目的：流式回复里的代码块随后续片段更新；潜在缺陷：不写语言（或写 text、不认识的语言）的代码块停在首次挂载时的片段，
// 屏幕上只剩「- `」（着色插件返回 null 又不回调，Streamdown 沿用首次挂载时的原文）。
test("流式输出的无语言代码块随后续片段更新到完整内容", async ({ page }) => {
  const input = page.getByLabel("消息输入");
  await input.click();
  await page.keyboard.insertText("code-fence-stream 代码块");
  await page.keyboard.press("Enter");

  const code = page.locator('.aui-md [data-streamdown="code-block"] pre').last();
  await expect(page.locator('[data-slot="prose-part"]').last()).toContainText("就这样。");
  await expect(code).toContainText("- `old_string` must match the file exactly");
  await expect(code).toContainText("- `replace_all: true` replaces every occurrence instead.");
});
