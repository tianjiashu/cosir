import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { dragSelect } from "./text-selection-helpers";
import { toolCallPart } from "../unit/transport-fixtures";

/**
 * 工具卡的结果正文与对象（方案「有意改变」第 10 条）：diff、网页结果、子 Agent 输出可复制、可选中摘录；文件变更与回合改动卡
 * 的路径可开、右键是完整的文件菜单、可拖出；网页工具卡的标题登记为网址对象。
 *
 * 潜在缺陷：diff 行是库画的表格，没有行元素时选中几行拼成一行、行号混进摘录、看不出增删；改动卡的行整行是展开按钮，
 * 路径里再塞按钮会嵌套，于是只能右键或行尾「打开」；复制按钮复制了界面上被截断的样子而不是原文。
 */
const SESSION_ID = 61;
const PATCH = "diff --git a/notes.txt b/notes.txt\n--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n keep\n-start\n+final\n";
const FINAL_OUTPUT = "子任务完成：\n第一行结论\n第二行结论";

const STATE = completedState(1, { id: "u-1", parts: [{ type: "text", text: "改一下", status: "completed" }] }, [
  toolCallPart("edit", "edit_file", {
    status: "completed", args: { path: "notes.txt" },
    displayData: { kind: "file-changes", changes: [
      { workspacePath: "notes.txt", absolutePath: "/w/notes.txt", status: "modified", insertions: 1, deletions: 1, patch: PATCH },
      { workspacePath: "other.txt", absolutePath: "/w/other.txt", status: "added", insertions: 1, deletions: 0, patch: "diff --git a/other.txt b/other.txt\n--- /dev/null\n+++ b/other.txt\n@@ -0,0 +1 @@\n+hello\n" },
    ] },
  }),
  toolCallPart("search", "web_search", {
    status: "completed", args: { query: "docs" },
    displayData: { kind: "web-search-results", query: "docs", results: [
      { title: "Example Docs", url: "https://example.com/docs" },
      { title: "", url: "https://example.org/" },
    ] },
  }),
  toolCallPart("page", "browser_navigate", {
    status: "completed", args: { url: "https://example.com/guide" },
    displayData: { kind: "browser-page", tab_id: "tab-1", url: "https://example.com/guide", title: "Example Guide" },
  }),
  toolCallPart("read", "session_read", {
    status: "completed", args: { session_id: 7 },
    displayData: { kind: "agent-session-result", operation: "read", session_id: 7, agent_name: "助手", final_output: FINAL_OUTPUT, end_reason: null },
  }),
  { type: "text", text: "改好了", status: "completed", finalReply: true },
]);

test.beforeEach(async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "工具卡对象" } });
  await installFakeDesktopHost(page);
  await seedState(page.request, SESSION_ID, STATE);
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
});

const menu = (page: Page) => page.getByRole("menu");
const item = (page: Page, name: string) => menu(page).getByRole("menuitem", { name, exact: true });
const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

/** 展开过程（回复落定后收成摘要）、过程段与其中一条调用。 */
async function expandCall(page: Page, toolCallId: string) {
  const process = page.locator('[data-slot="process-head"]');
  if (await process.count() && await process.getAttribute("aria-expanded") === "false") await process.click();
  const head = page.locator('[data-slot="activity-head"]');
  if (await head.getAttribute("aria-expanded") === "false") await head.click();
  const call = page.locator(`[data-tool-call-id="${toolCallId}"]`);
  const row = call.locator('[data-slot="call-row"]');
  if (await row.getAttribute("aria-expanded") === "false") await row.click();
  return call;
}

/** 点发送，从请求正文里读出摘录胶囊的原文（同 `reply-quotes.spec.ts`）。 */
async function sentQuoteText(page: Page): Promise<string | undefined> {
  const request = page.waitForRequest((req) => req.url().endsWith(`/sessions/${SESSION_ID}/messages`) && req.method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const text = ((await request).postDataJSON() as { message: { parts: { text: string }[] } }).message.parts[0]!.text;
  const raw = /<quote [^>]*?text="([^"]*)"/.exec(text)?.[1];
  return raw?.replaceAll("&#10;", "\n").replaceAll("&#96;", "`").replaceAll("&quot;", '"').replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
}

test("改动卡的 diff：选中几行添加到对话是带 +/- 前缀的 diff 片段，行号与跳过行不进摘录；「复制补丁」复制补丁原文", async ({ page }) => {
  const card = page.locator('[data-slot="changes-card"]');
  await card.getByRole("button", { name: /notes\.txt/ }).first().click();
  const diff = card.locator(".aui-diff-view").first();
  await expect(diff).toContainText("final");

  await dragSelect(page, card, "keep", "final");
  await page.locator('[data-slot="selection-toolbar"]').getByRole("button", { name: "添加到对话", exact: true }).click();
  const box = page.getByLabel("写批注");
  await box.press("Enter");
  await expect(box).toHaveCount(0);
  expect(await sentQuoteText(page)).toBe("```text\nkeep\n-start\n+final\n```");

  await diff.hover();
  await card.getByRole("button", { name: "复制补丁" }).first().click();
  await expect.poll(() => clipboard(page)).toBe(PATCH);
});

test("改动卡的文件行：右键是文件菜单，行尾「打开」，行可拖出", async ({ page }) => {
  const card = page.locator('[data-slot="changes-card"]');
  const row = card.getByRole("button", { name: /notes\.txt/ }).first();
  await expect(row).toHaveAttribute("draggable", "true");
  await row.hover();
  await expect(card.getByRole("button", { name: "在文件浏览器打开 notes.txt" })).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("changes-card-row-open.png") });

  await row.click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
  await menu(page).getByRole("menuitem", { name: "复制", exact: true }).hover();
  await item(page, "相对路径").click();
  await expect.poll(() => clipboard(page)).toBe("notes.txt");
});

test("文件变更调用的展开体：每个文件的路径可点、右键是文件菜单、可拖出", async ({ page }) => {
  const call = await expandCall(page, "edit");
  const other = call.getByRole("button", { name: /other\.txt/ });
  await expect(other).toHaveAttribute("title", "打开 other.txt");
  await expect(other).toHaveAttribute("draggable", "true");
  await other.click({ button: "right" });
  await expect(item(page, "添加到对话")).toBeVisible();
  await page.keyboard.press("Escape");
  // 每个文件的 diff 各有自己的「复制补丁」。
  await expect(call.getByRole("button", { name: "复制补丁" })).toHaveCount(2);
});

test("网页搜索结果：一行一个可摘录块（网址作行首），「复制结果」给标题与网址", async ({ page }) => {
  const call = await expandCall(page, "search");
  // 标题是链接，按在链接上拖动是拖走链接（浏览器默认），从行首图标处开始拖选。
  const row = call.locator("li").first();
  const icon = (await row.locator("svg, span[aria-hidden]").first().boundingBox())!;
  const title = (await row.getByRole("link").boundingBox())!;
  await page.mouse.move(icon.x + 1, icon.y + icon.height / 2);
  await page.mouse.down();
  await page.mouse.move(title.x + title.width - 1, title.y + title.height / 2, { steps: 8 });
  await page.mouse.up();
  await page.locator('[data-slot="selection-toolbar"]').getByRole("button", { name: "添加到对话", exact: true }).click();
  await page.getByLabel("写批注").press("Enter");
  expect(await sentQuoteText(page)).toBe("```text\nhttps://example.com/docs Example Docs\n```");

  await call.locator("ul").hover();
  await call.getByRole("button", { name: "复制结果" }).click();
  await expect.poll(() => clipboard(page)).toBe("Example Docs\nhttps://example.com/docs\n\nhttps://example.org/");
});

test("网页工具卡的标题登记为网址对象：右键可复制链接", async ({ page }) => {
  await expandCall(page, "search");
  const label = page.locator('[data-tool-call-id="page"] [data-slot="call-meta"]').getByText("Example Guide");
  await label.click({ button: "right" });
  await expect(item(page, "复制链接")).toBeVisible();
  await item(page, "复制链接").click();
  await expect.poll(() => clipboard(page)).toBe("https://example.com/guide");
});

test("子 Agent 的最终输出：「复制输出」复制原文", async ({ page }) => {
  const call = await expandCall(page, "read");
  await call.getByText("第一行结论").hover();
  await call.getByRole("button", { name: "复制输出" }).click();
  await expect.poll(() => clipboard(page)).toBe(FINAL_OUTPUT);
  await page.screenshot({ path: test.info().outputPath("agent-output-copy.png") });
});
