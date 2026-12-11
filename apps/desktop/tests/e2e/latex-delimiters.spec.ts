import { expect, test, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { dragSelect, quoteSelection } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 模型常用 `\(…\)`、`\[…\]` 写公式，渲染端只认 `$$`（`lib/markdown/latex-delimiters.ts`）。用库的真实渲染核对：对话、用户
 * 消息、文件预览与摘录弹窗同一条规则，换算规则本身的边界在单测里。
 */
const SESSION_ID = 42;
const TEXT = "设 \\(a_1+b_1\\) 成立：\n\n\\[\nE = mc^2\n- c\n\\]\n\n代码 `\\(x\\)` 与引文 \\[1\\] 不变。\n\n| 名 | 式 |\n|---|---|\n| 甲 | \\(x^2\\) |";

async function open(page: Page, reply: string, user = "问题") {
  await installFakeDesktopHost(page, { platform: "darwin" });
  await stubWorkspaceFiles(page, { files: { "docs/report.md": { size: 80, kind: "markdown" } } });
  await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text: TEXT, offset: 0, next_offset: null, size: 80 } }));
  await seedState(page.request, SESSION_ID, completedState(1,
    { id: "u-1", parts: [{ type: "text", text: user, status: "completed" }] },
    [{ type: "text", text: reply, status: "completed", finalReply: true } as TransportMessagePart]));
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
}

/** 页面上的公式，按顺序给出 TeX 与是不是独立成段。 */
const formulas = (scope: Locator) => scope.locator(".katex").evaluateAll((items) =>
  items.map((item) => [item.querySelector("annotation")?.textContent, item.parentElement!.matches(".katex-display")]));
const EXPECTED = [["a_1+b_1", false], ["E = mc^2\n- c", true], ["x^2", false]];

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "公式" } });
});

test("对话：两种写法都显示成公式，代码与引文编号不变", async ({ page }) => {
  await open(page, TEXT);
  const reply = page.locator('[data-role="assistant"]');
  await expect.poll(() => formulas(reply)).toEqual(EXPECTED);
  await expect(reply).toContainText("代码 \\(x\\) 与引文 [1] 不变。");
});

test("用户消息：没有胶囊与带胶囊的都显示成公式", async ({ page }) => {
  for (const prefix of ["", '看 <ref path="docs/report.md" /> '] as const) {
    await open(page, "好的。", `${prefix}求 \\(x^2\\) 的导数`);
    await expect.poll(() => formulas(page.locator('[data-role="user"]'))).toEqual([["x^2", false]]);
  }
});

test("文件预览：同一条规则，源码行号仍按原文", async ({ page }) => {
  await open(page, "[打开报告](docs/report.md)");
  await page.getByRole("link", { name: "打开报告" }).click();
  const preview = page.locator('[data-slot="markdown-preview"]');
  await expect.poll(() => formulas(preview)).toEqual(EXPECTED);
  await expect(preview.locator("table")).toHaveAttribute("data-source-line", String(TEXT.split("\n").findIndex((line) => line.startsWith("| 名")) + 1));
});

// 潜在缺陷：公式里以「-」开头的一行被切成列表，或没写完的公式把后面的字吞掉。
test("流式输出：写完一个显示一个，没写完的先是普通文字", async ({ page }) => {
  await open(page, "占位");
  const state = completedState(1, { id: "u-1", parts: [{ type: "text", text: "问题", status: "completed" }] }, [{ type: "text", text: "设 ", status: "running" } as TransportMessagePart]);
  state.messages[1]!.outcome = null;
  Object.assign(state.activity!, { status: "running", endReason: null, error: null, launch: { modelConfigId: "demo/demo-model", reasoningEffort: null } });
  await page.request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: SESSION_ID, hold: true, state } });
  await page.reload();
  const reply = page.locator('[data-role="assistant"]');
  await expect(reply).toContainText("设");
  const append = (text: string) => page.request.post(`${API_ORIGIN}/__test__/append-text`, { data: { sessionId: SESSION_ID, messageIndex: 1, partIndex: 0, text } });
  await append("\\(a_1");
  await expect(reply).toContainText("(a_1");
  expect(await formulas(reply)).toEqual([]);
  await append("\\) 成立：\n\n\\[\nE = b\n- c");
  await expect.poll(() => formulas(reply)).toEqual([["a_1", false]]);
  await append("\n\\]\n\n后文");
  await expect.poll(() => formulas(reply)).toEqual([["a_1", false], ["E = b\n- c", true]]);
  await expect(reply.locator("li")).toHaveCount(0);
  await expect(reply).toContainText("后文");
});

// 潜在缺陷：摘录收的是原文里的写法，首行预览或弹窗里又变回普通括号。
test("从文件里整段摘录：首行预览与弹窗里仍是公式", async ({ page }) => {
  await open(page, "[打开报告](docs/report.md)");
  await page.getByRole("link", { name: "打开报告" }).click();
  const preview = page.locator('[data-slot="markdown-preview"]');
  await expect(preview.locator(".katex").first()).toBeVisible();
  await dragSelect(page, preview, "设", "成立：");
  await quoteSelection(page);
  const bar = page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
  await expect(bar).toContainText("设 a_1+b_1 成立：");
  await bar.getByRole("button", { name: /^查看摘录/ }).click();
  await expect.poll(() => formulas(page.getByRole("dialog"))).toEqual([["a_1+b_1", false]]);
});
