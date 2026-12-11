import { expect, test, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { toolCallPart } from "../unit/transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { dragSelect, PRESS_MS, quoteSelection, submitAnnotation } from "./text-selection-helpers";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 选中文字后的动作：各内容面右键菜单里的「复制」「摘录」按真人节奏（按住再松开）都要有结果，加完能接着写。
 * 潜在缺陷：浏览器在按下菜单项时就清掉选区，松开时动作读到空选区、无声落空；测试按下即松开时抢在清掉之前，看不出来。
 */
const SESSION_ID = 42;
const TEXT = "第一段文字用于摘录，这里是一句完整的话。";
const CODE = "const first = 1;\nconst second = 2;\nconst third = 3;\n";

/** 一页、一行文字的最小 PDF：文字层由 pdf.js 照常渲染。 */
function onePagePdf(text: string): Buffer {
  const stream = `BT /F1 18 Tf 40 160 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 220] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = body.length;
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  return Buffer.from(`${body}xref\n0 6\n0000000000 65535 f \n${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${body.length}\n%%EOF`, "latin1");
}

const LETTER = { type: "agent-message", id: "11", text: "来信内容：顺便看一下注册流程", source: { sessionId: 9, name: "主会话", report: null } } as TransportMessagePart;
const REPLY: TransportMessagePart = { type: "text", text: `${TEXT}\n\n[文档](docs/report.md) [源码](src/main.ts) [预算](docs/brief.pdf)`, status: "completed", finalReply: true };

async function open(page: Page, parts: TransportMessagePart[] = [REPLY]) {
  await installFakeDesktopHost(page, { platform: "darwin" });
  await stubWorkspaceFiles(page, { files: { "docs/report.md": { size: 80, kind: "markdown" }, "src/main.ts": { size: 80 }, "docs/brief.pdf": { size: 900 } } });
  await page.route(/\/files\/text/, (route) => route.fulfill({ json: { text: route.request().url().includes("main.ts") ? CODE : `# 报告\n\n${TEXT}\n`, offset: 0, next_offset: null, size: 80 } }));
  await page.route(/\/files\/info\?.*brief\.pdf/, (route) => route.fulfill({ json: { path: "docs/brief.pdf", name: "brief.pdf", root_path: "/demo", size: 900, modified_ns: 1, version: "v1", kind: "pdf", mime: "application/pdf", width: null, height: null } }));
  await page.route(/\/files\/resource\?.*brief\.pdf/, (route) => route.fulfill({ body: onePagePdf("Budget is split by week and capped"), contentType: "application/pdf" }));
  await seedState(page.request, SESSION_ID, completedState(1, { id: "u-1", parts: [{ type: "text", text: `用户说：${TEXT}`, status: "completed" }] }, parts));
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(input(page)).toBeEditable();
}

const input = (page: Page) => page.getByLabel("消息输入", { exact: true });
const quotes = (page: Page) => page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
const menu = (page: Page) => page.getByRole("menu");
const quoteItem = (page: Page) => menu(page).getByRole("menuitem", { name: /^摘录\s*(⌘|Ctrl)/ });
const copyItem = (page: Page) => menu(page).getByRole("menuitem", { name: /^复制\s*(⌘|Ctrl)/ });
const preview = (page: Page) => page.getByTestId("workspace-files-surface");

async function openPreview(page: Page, link: string, ready: string) {
  await page.getByRole("link", { name: link }).click();
  await expect(preview(page).getByText(ready).first()).toBeVisible({ timeout: 15_000 });
}

/** 各内容面里用真实鼠标选中一段，返回选中文字里应有的一截。 */
const SURFACES: { surface: string; parts?: TransportMessagePart[]; select: (page: Page) => Promise<string> }[] = [
  { surface: "Agent 回复", select: async (page) => { await dragSelect(page, page.locator('[data-role="assistant"]'), "第一段", "完整"); return "文字用于摘录"; } },
  { surface: "我的消息", select: async (page) => { await dragSelect(page, page.locator('[data-role="user"]'), "用户说", "完整"); return "文字用于摘录"; } },
  {
    surface: "Agent 来信", parts: [LETTER, REPLY],
    select: async (page) => {
      const head = page.locator('[data-slot="process-head"]');
      if (await head.count() && await head.getAttribute("aria-expanded") === "false") await head.click();
      await page.locator('[data-slot="agent-message-toggle"]').click();
      const body = page.locator('[data-slot="agent-message-body"]');
      await expect(body).toContainText("注册流程");
      await dragSelect(page, body, "来信内容", "流程");
      return "顺便看一下";
    },
  },
  { surface: "文件预览渲染视图", select: async (page) => { await openPreview(page, "文档", "第一段文字"); await dragSelect(page, preview(page), "第一段", "完整"); return "文字用于摘录"; } },
  {
    surface: "文件预览源码视图",
    select: async (page) => {
      await openPreview(page, "源码", "second");
      const lines = preview(page).locator(".cm-line");
      const [first, second] = [(await lines.nth(0).boundingBox())!, (await lines.nth(1).boundingBox())!];
      await page.mouse.move(first.x + 8, first.y + first.height / 2);
      await page.mouse.down();
      await page.mouse.move(first.x + 100, second.y + second.height / 2, { steps: 6 });
      await page.mouse.up();
      return "const first = 1;";
    },
  },
  { surface: "PDF 预览", select: async (page) => { await openPreview(page, "预算", "Budget is split"); await dragSelect(page, preview(page), "Budget", "capped"); return "split by week"; } },
];

/** 在选中的文字上右键打开菜单（用户是对着选中的字点右键）。 */
async function openMenu(page: Page) {
  await expect(page.locator('[data-slot="selection-toolbar"]')).toBeVisible();
  const point = await page.evaluate(() => {
    const rect = [...window.getSelection()!.getRangeAt(0).getClientRects()].find((item) => item.width > 20)!;
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  });
  await page.mouse.click(point.x, point.y, { button: "right", delay: PRESS_MS });
  await expect(quoteItem(page)).toBeVisible();
}

const clipboard = (page: Page) => page.evaluate(() => navigator.clipboard.readText());

test.beforeEach(async ({ request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "选区动作" } });
});

for (const { surface, parts, select } of SURFACES) test(`${surface}：右键「复制」与「摘录」都有结果，加完光标在输入框里`, async ({ page }) => {
  await open(page, parts);
  const expected = await select(page);
  await openMenu(page);
  await copyItem(page).click({ delay: PRESS_MS });
  await expect.poll(() => clipboard(page)).toContain(expected);

  // 复制不动选区，接着在同一段上摘录。
  await openMenu(page);
  await quoteItem(page).click({ delay: PRESS_MS });
  await submitAnnotation(page);
  await expect(quotes(page)).toHaveCount(1);
  await expect(quotes(page)).toContainText(surface === "文件预览源码视图" ? "main.ts" : expected);
  await expect(input(page)).toBeFocused();
  await page.keyboard.type("追问");
  await expect(input(page)).toHaveText("追问");
});

test("先按到分隔线、再点菜单项：选区还在，照常摘录", async ({ page }) => {
  await open(page);
  await SURFACES[0]!.select(page);
  await openMenu(page);
  const line = (await menu(page).getByRole("separator").first().boundingBox())!;
  await page.mouse.click(line.x + line.width / 2, line.y, { delay: PRESS_MS });
  await quoteItem(page).click({ delay: PRESS_MS });
  await submitAnnotation(page);
  await expect(quotes(page)).toHaveCount(1);
});

// 回复还在生成、内容被替换时，菜单开着选区也可能消失：要告诉用户，不能点了没反应。
for (const { action, item } of [{ action: "复制", item: copyItem }, { action: "摘录", item: quoteItem }]) test(`菜单开着时选区消失：点「${action}」提示重新选择`, async ({ page }) => {
  await open(page);
  await SURFACES[0]!.select(page);
  await openMenu(page);
  await page.evaluate(() => window.getSelection()!.removeAllRanges());
  await item(page).click({ delay: PRESS_MS });
  await expect(page.getByText("选中的文字已经变了，请重新选择")).toBeVisible();
  await expect(quotes(page)).toHaveCount(0);
});

// 输入框在模态弹层背后时把光标送过去，用户就在对着看不见的地方打字。
test("全屏输出阅读器里摘录：批注框能写字，摘录加上了，光标留在弹窗里", async ({ page }) => {
  await open(page, [toolCallPart("cmd", "execute_terminal", { status: "completed", args: { command: "echo" }, displayData: { kind: "terminal-result", output: "first-line here\n" } }), REPLY]);
  const process = page.locator('[data-slot="process-head"]');
  if (await process.getAttribute("aria-expanded") === "false") await process.click();
  await page.locator('[data-slot="activity-head"]').click();
  await page.locator('[data-tool-call-id="cmd"] [data-slot="call-row"]').click();
  await page.getByRole("button", { name: "查看输出" }).click();
  const dialog = page.getByRole("dialog");
  const row = dialog.locator(".xterm-rows > div").first();
  await expect(row).toContainText("first-line");
  const box = (await row.boundingBox())!;
  await page.mouse.click(box.x + 20, box.y + box.height / 2, { clickCount: 3 });
  await quoteSelection(page, "看这行");
  await expect(page.locator("[data-quote-bar]")).toHaveCount(1);
  await page.keyboard.type("x");
  await expect(page.locator('[aria-label="消息输入"]')).toHaveText("");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(quotes(page)).toContainText("终端输出");
});
