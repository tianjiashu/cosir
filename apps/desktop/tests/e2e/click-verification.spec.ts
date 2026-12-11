import { expect, test, type Page } from "@playwright/test";

import { API_ORIGIN as origin } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * Agent 写的内容照常显示成可点，点了才验证：不存在就提示一句，不留下空面板或错误标签。会话、终端、网页标签的引用见
 * `entity-references.spec.ts`。
 */

const SESSION_ID = 42;
const replies = (page: Page) => page.locator('main [data-role="assistant"]');
const toast = (page: Page, text: string) => page.locator("[data-sonner-toast]").getByText(text, { exact: true });

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID } });
});

test("文件、文件夹、本机网页：显示时不问后端，点了才问；不存在只提示、不打开", async ({ page, request }) => {
  await seedState(request, SESSION_ID, completedState(1, { id: "u", parts: [{ type: "text", text: "看看" }] }, [{
    type: "text", status: "completed", finalReply: true,
    text: "[源码](src/app.ts)、[组件](src/components)、[旧文件](src/gone.ts)、[旧目录](src/gone/)、[旧报告](out/gone.html)、`src/lost.ts`",
  }]));
  await installFakeDesktopHost(page, { browser: { live: true } });
  await stubWorkspaceFiles(page, { files: { "src/app.ts": { size: 8 } }, directories: { "": ["src"], src: ["components"], "src/components": [] } });
  const asked: string[] = [];
  page.on("request", (sent) => { const url = new URL(sent.url()); if (url.pathname.endsWith("/files/entry")) asked.push(url.searchParams.get("path")!); });
  await page.goto(`/sessions/${SESSION_ID}`);
  const reply = replies(page).last();
  await expect(reply.getByRole("link")).toHaveCount(5);
  await page.waitForTimeout(300);
  expect(asked).toEqual([]);

  const panel = page.locator("aside[data-dock-panel]");
  for (const [name, path] of [["旧文件", "src/gone.ts"], ["旧目录", "src/gone"], ["旧报告", "out/gone.html"]]) {
    await reply.getByRole("link", { name, exact: true }).click();
    await expect(toast(page, `文件不存在：${path}`)).toBeVisible();
    await expect(reply.getByRole("link", { name, exact: true })).toHaveCount(0);
    await expect(reply).toContainText(name);
  }
  await reply.locator('[data-slot="workspace-code-link"]').click();
  await expect(toast(page, "文件不存在：src/lost.ts")).toBeVisible();
  await expect(panel).toHaveCount(0);
  expect((await fakeBrowserCalls(page)).filter(({ method }) => method === "open")).toEqual([]);

  // 文件夹链接末尾没写 `/` 也在文件树里展开，不当成文件读。
  await reply.getByRole("link", { name: "组件" }).click();
  await expect(panel.getByRole("treeitem", { name: "components" })).toBeVisible();
  await expect(panel.getByText("文件读取失败")).toHaveCount(0);
  expect(asked).toEqual(["src/gone.ts", "src/gone", "out/gone.html", "src/lost.ts", "src/components"]);
});

test("点早了的路径：下一次运行结束后恢复可点", async ({ page, request }) => {
  const state = completedState(1, { id: "u", parts: [{ type: "text", text: "写份报告" }] }, [{ type: "text", status: "completed", finalReply: true, text: "稍后写到 [报告](out/report.md)" }]);
  await seedState(request, SESSION_ID, state);
  await stubWorkspaceFiles(page);
  await page.goto(`/sessions/${SESSION_ID}`);
  const link = replies(page).last().getByRole("link", { name: "报告" });
  await link.click();
  await expect(link).toHaveCount(0);
  await seedState(request, SESSION_ID, { ...state, activity: { ...state.activity!, status: "running", endReason: null } });
  await expect(page.getByRole("button", { name: "停止" })).toBeVisible();
  await seedState(request, SESSION_ID, state);
  await expect(link).toBeVisible();
});

test("标题跳转按文字找：只在自己这条回复里，找不到就提示", async ({ page, request }) => {
  const filler = Array.from({ length: 40 }, (_, index) => `第 ${index} 段`).join("\n\n");
  const message = (turn: number) => ({
    user: { id: `u${turn}`, role: "user" as const, turn, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text" as const, text: `问 ${turn}`, status: "completed" as const }] },
    assistant: {
      id: `assistant-turn-${turn}`, role: "assistant" as const, turn, inherited: false, origin: null, clientMessageId: null,
      parts: [{ type: "text" as const, status: "completed" as const, finalReply: true, text: `[见结论 ${turn}](#1-结论--建议) [没有的](#不存在) [第二个](#重名-1) [公式](#能量-emc2)\n\n${filler}\n\n## 1. 结论 & 建议\n\n第 ${turn} 条的结论\n\n## 重名\n\n${filler}\n\n## 重名\n\n第 ${turn} 个重名\n\n${filler}\n\n## 能量 $$E=mc^2$$\n\n第 ${turn} 条的公式` }],
      outcome: { status: "completed" as const, endReason: "end", error: null, durationMs: 0 },
    },
  });
  const state = completedState(2, { id: "x", parts: [] }, []);
  await seedState(request, SESSION_ID, { ...state, messages: [1, 2].flatMap((turn) => { const { user, assistant } = message(turn); return [user, assistant]; }) });
  await page.goto(`/sessions/${SESSION_ID}`);
  const link = page.getByRole("link", { name: "见结论 2" });
  await link.scrollIntoViewIfNeeded();
  await link.click();
  await expect(page.getByText("第 2 条的结论")).toBeInViewport();
  await expect(page.getByText("第 1 条的结论")).not.toBeInViewport();
  for (const [name, landing] of [["第二个", "第 2 个重名"], ["公式", "第 2 条的公式"]]) {
    await page.getByRole("link", { name, exact: true }).last().click();
    await expect(page.getByText(landing)).toBeInViewport();
  }
  await page.getByRole("link", { name: "没有的" }).last().click();
  await expect(toast(page, "找不到「不存在」这一节")).toBeVisible();
});
