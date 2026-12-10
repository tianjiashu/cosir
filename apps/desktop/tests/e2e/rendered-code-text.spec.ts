import { expect, test, type Page } from "@playwright/test";
import { fromMarkdown } from "mdast-util-from-markdown";
import type { Code, Nodes } from "mdast";
import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN } from "./e2e-env";

/**
 * 从页面上的代码块还原出的代码与原文逐字一致（`lib/markdown/rendered-code-text.ts`）。用库的真实渲染而不是手写 DOM：
 * 库怎么表示空行是它的内部写法，升级后变了要在这里失败。样例带开头的空行、单个空行与连续空行；末尾的空行
 * 库不渲染，不在其列。
 */
const CODE = "\nconst a = 1;\n\nconst b = 2;\n\n\nif (a) {\n  b();\n}";
const fence = (language: string) => `\`\`\`${language}\n${CODE}\n\`\`\``;
const indented = (markdown: string) => markdown.split("\n").map((line) => (line ? `  ${line}` : "")).join("\n");

async function openReply(page: Page, request: Parameters<typeof seedState>[0], reply: string) {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 100, title: "代码还原" } });
  await seedState(request, 100, completedState(70, {
    id: "code-user",
    parts: [{ type: "text", text: "看代码", status: "completed" }],
  }, [{ type: "text", text: reply, status: "completed" }]));
  await page.goto("/sessions/100");
  await expect(page.locator('[data-role="assistant"] pre > code > span')).toHaveCount(CODE.split("\n").length);
}

/** 选中代码里从 `from` 到 `to`（含）的文字，经真实入口的摘录函数取出 Markdown。 */
function excerptOf(page: Page, from: string, to: string): Promise<string | null> {
  return page.locator('[data-role="assistant"]').evaluate(async (root, [start, end, blocksModule, excerptModule]) => {
    const { excerptBlocksIn } = await import(/* @vite-ignore */ blocksModule) as typeof import("../../lib/text-selection/excerpt-blocks");
    const { blocksWithSelectedText, selectionExcerpt } = await import(/* @vite-ignore */ excerptModule) as typeof import("../../lib/text-selection/selection-excerpt");
    const walker = document.createTreeWalker(root.querySelector("pre > code")!, NodeFilter.SHOW_TEXT);
    const nodes: Text[] = [];
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    const range = document.createRange();
    const first = nodes.find((node) => node.data.includes(start))!;
    const last = nodes.findLast((node) => node.data.includes(end))!;
    range.setStart(first, first.data.indexOf(start));
    range.setEnd(last, last.data.lastIndexOf(end) + end.length);
    return selectionExcerpt(range, blocksWithSelectedText(range, excerptBlocksIn(root as HTMLElement)));
  }, [from, to, "/lib/text-selection/excerpt-blocks.ts", "/lib/text-selection/selection-excerpt.ts"] as const);
}

function codeBlocks(node: Nodes): Code[] {
  if (node.type === "code") return [node];
  return "children" in node ? node.children.flatMap(codeBlocks) : [];
}

for (const language of ["ts", "text"]) {
  test(`选中整段 ${language} 代码：摘录取原文`, async ({ page, request }) => {
    await openReply(page, request, fence(language));
    const excerpt = await excerptOf(page, "const", "}");
    expect(codeBlocks(fromMarkdown(excerpt!))).toMatchObject([{ lang: language, value: CODE }]);
  });

  test(`选中一部分 ${language} 代码：空行不多不少`, async ({ page, request }) => {
    await openReply(page, request, fence(language));
    const excerpt = await excerptOf(page, "a", "b");
    expect(codeBlocks(fromMarkdown(excerpt!))).toMatchObject([{ lang: language, value: "a = 1;\n\nconst b = 2;\n\n\nif (a) {\n  b" }]);
  });
}

// 目的：选区完全在代码块里时按代码摘录，不管它嵌在哪；潜在缺陷：先按外层的列表处理，代码被压成一行、围栏丢失。
for (const [container, wrap] of Object.entries({
  列表: (code: string) => `- 步骤\n\n${indented(code)}\n- 第二项`,
  引文: (code: string) => code.split("\n").map((line) => `> ${line}`).join("\n"),
})) {
  test(`选中${container}里的代码：仍是带换行的代码块`, async ({ page, request }) => {
    await openReply(page, request, wrap(fence("ts")));
    const nodes = fromMarkdown((await excerptOf(page, "a", "b"))!).children;
    expect(nodes).toMatchObject([{ type: "code", lang: "ts", value: "a = 1;\n\nconst b = 2;\n\n\nif (a) {\n  b" }]);
  });
}

test("复制回复：HTML 与纯文本里的代码都与原文一致", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openReply(page, request, `前文\n\n${fence("ts")}\n\n后文`);
  await page.locator('[data-role="assistant"] p').first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制回复" }).click();
  const copied = () => page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    const read = async (type: string) => (await item.getType(type)).text();
    const html = new DOMParser().parseFromString(await read("text/html"), "text/html");
    return { code: html.querySelector("pre > code")?.textContent, text: await read("text/plain") };
  });
  await expect.poll(async () => (await copied()).code).toBe(CODE);
  expect((await copied()).text).toContain("const a = 1;\n\nconst b = 2;\n\n\nif (a) {\n  b();\n}");
});
