import { expect, test, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { API_ORIGIN as origin } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 侧栏「产出」的每一行与对话里的交付胶囊是同一个对象：右键是对象菜单，文件与目录悬停出「⋯」、可拖到访达；网址只有
 * 右键里的网址动作。宿主是替身，文件出口只记调用。
 */

const SESSION_ID = 42;
const ROOT = "/demo";
const LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };

const file = (workspacePath: string | null, absolutePath: string) =>
  ({ type: "file", key: absolutePath, caption: null, workspacePath, absolutePath, kind: "text", size: 1229, width: null, height: null }) as const;
const DELIVERABLES = [
  file("docs/report.md", `${ROOT}/docs/report.md`),
  { type: "url", key: "https://example.com/", caption: "站点", url: "https://example.com" },
] as const;
const PRESENT: TransportMessagePart = {
  type: "tool-call", toolCallId: "call-files", toolName: "present_deliverables", presentation: "quiet",
  args: { items: DELIVERABLES.map((item) => ({ target: item.key })) },
  status: "completed", awaitingUser: false, deliverables: [...DELIVERABLES],
};

const row = (page: Page, name: string) => page.getByRole("region", { name: "产出" }).locator("li").filter({ hasText: name });

test.beforeEach(async ({ page, request }) => {
  await stubWorkspaceFiles(page, { files: { "docs/report.md": { size: 1229, kind: "markdown" } }, directories: { "": ["docs"] } });
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "产出对象" } });
  const state = completedState(1, { id: "u-1", parts: [{ type: "text", text: "写一份报告", status: "completed" }] }, [
    PRESENT, { type: "text", text: "报告写好了。", status: "completed", finalReply: true },
  ]);
  await seedState(request, SESSION_ID, { ...state, activity: { ...state.activity!, launch: LAUNCH } });
  await installFakeDesktopHost(page, { platform: "darwin" });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(row(page, "report.md")).toBeVisible();
});

test("产出的文件行：悬停出「⋯」、右键是同一份对象菜单，复制文件本身与另存为交给宿主", async ({ page }) => {
  await row(page, "report.md").hover();
  await page.screenshot({ path: test.info().outputPath("outputs-row-hover.png") });
  await row(page, "report.md").getByRole("button", { name: "更多操作 report.md" }).click();
  await expect(page.getByRole("menuitem")).toHaveText(["添加到对话", "复制", "另存为", "打开方式", "在访达中显示"]);
  // 菜单打开时整页锁住指针，侧栏不例外：否则隔着菜单还能点到侧栏。
  await expect(page.locator("[data-conversation-aside]")).toHaveCSS("pointer-events", "none");
  await page.getByRole("menuitem", { name: "另存为" }).click();

  await row(page, "report.md").locator('[data-slot="aside-output"]').click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveText(["添加到对话", "复制", "另存为", "打开方式", "在访达中显示"]);
  await page.getByRole("menuitem", { name: "添加到对话" }).click();
  await expect(page.getByLabel("消息输入").locator("[data-workspace-reference]")).toContainText("report.md");

  await expect.poll(async () => (await fakeBrowserCalls(page)).filter((call) => call.method.startsWith("files."))).toEqual([
    { method: "files.saveAs", args: [{ path: `${ROOT}/docs/report.md` }] },
  ]);
});

test("产出的文件行可拖出；网址行不可拖、没有「⋯」，右键只有网址动作", async ({ page }) => {
  await expect(row(page, "report.md")).toHaveAttribute("draggable", "true");
  await row(page, "report.md").dispatchEvent("dragstart");
  await expect.poll(async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.startDrag")).toEqual([
    { method: "files.startDrag", args: [[`${ROOT}/docs/report.md`]] },
  ]);

  const url = row(page, "站点");
  await expect(url).not.toHaveAttribute("draggable", "true");
  await url.hover();
  await expect(url.getByRole("button", { name: /^更多操作/ })).toHaveCount(0);
  await url.locator('[data-slot="aside-output"]').click({ button: "right" });
  await expect(page.getByRole("menuitem")).toHaveText(["在内置浏览器打开", "用默认浏览器打开", "复制链接"]);
});
