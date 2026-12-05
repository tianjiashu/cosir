import { expect, test, type Locator } from "@playwright/test";
import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN } from "./e2e-env";

/*
 * styles/markdown.css 覆盖 Streamdown 的块级外观：表格无外框、按钮悬停才出现。
 * 表格按钮行没有 data-streamdown 标记，只能按结构定位，这里守护 Streamdown
 * 升级后结构变化导致覆盖静默失效。Mermaid 图表包装层与缩放控件同理。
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

test("代码块按钮悬停才出现", async ({ page }) => {
  const block = page.locator('.aui-md [data-streamdown="code-block"]').last();
  const actions = block.locator('[data-streamdown="code-block-actions"]');
  await expect(block).toBeVisible();
  await page.mouse.move(0, 0);
  await expect.poll(() => style(actions, "opacity")).toBe("0");
  await block.hover();
  await expect.poll(() => style(actions, "opacity")).toBe("1");
});

test("Mermaid 按原始宽度显示，缩放控件悬停才出现", async ({ page }) => {
  // 窄窗口下对话列让给侧栏后放不下原始宽度，图表收进列内是预期行为。
  await page.setViewportSize({ width: 1600, height: 900 });
  const block = page.locator('.aui-md [data-streamdown="mermaid-block"]').last();
  const svg = block.locator('[aria-label="Mermaid chart"] > svg');
  const zoom = block.getByRole("button", { name: "Zoom in" }).locator("..");
  await expect(svg).toBeVisible();
  // 包装层收缩时 SVG 会回落到 300px 默认宽度；撑满后应接近 Mermaid 声明的原始宽度。
  const { width, maxWidth } = await svg.evaluate((element) => ({
    width: element.getBoundingClientRect().width,
    maxWidth: Number.parseFloat(getComputedStyle(element).maxWidth),
  }));
  expect(maxWidth).toBeGreaterThan(300);
  expect(Math.abs(width - maxWidth)).toBeLessThan(2);
  await page.mouse.move(0, 0);
  await expect.poll(() => style(zoom, "opacity")).toBe("0");
  await block.hover();
  await expect.poll(() => style(zoom, "opacity")).toBe("1");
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

// 潜在缺陷：点过「复制」后按钮一直显示（点过的按钮留着焦点）。
test("代码块：点过按钮再移开就隐藏", async ({ page }) => {
  const block = page.locator('.aui-md [data-streamdown="code-block"]').last();
  const actions = block.locator('[data-streamdown="code-block-actions"]');
  await block.hover();
  await actions.getByRole("button").first().click();
  await page.mouse.move(0, 0);
  await expect.poll(() => style(actions, "opacity")).toBe("0");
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
