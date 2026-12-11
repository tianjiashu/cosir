import { writeFileSync } from "node:fs";

import { expect, test, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart, TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { toolCallPart } from "../unit/transport-fixtures";
import { openWorkspaceFiles } from "./workspace-files-dock";

/**
 * 对抗测试 · 跨面一致性矩阵（方案「行为账 · 有意改变」第 4 条）：同一个工作区文件 `docs/report.md` 同时出现在
 * 交付胶囊、产出侧栏、`<ref>` 胶囊、工具卡路径（改动卡与文件变更展开体）、回复里的链接、文件树与路径导航，
 * 各处对象菜单的项与顺序应相同；只允许「打开」类首项（及「打开方式」里的「在文件浏览器中打开」，身在文件浏览器里时不给）不同。
 *
 * 用户故事：用户在哪里看到这个文件，右键或「⋯」都能做同一组事，不必记住「侧栏能另存、胶囊不能」之类的差别。
 */
const SESSION_ID = 42;
const ROOT = "/demo";
const FILE = "docs/report.md";
const ABSOLUTE = `${ROOT}/${FILE}`;
const LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };

const DELIVERABLE = { type: "file", key: ABSOLUTE, caption: null, workspacePath: FILE, absolutePath: ABSOLUTE, kind: "text", size: 120, width: null, height: null } as const;
const PATCH = `diff --git a/${FILE} b/${FILE}\n--- a/${FILE}\n+++ b/${FILE}\n@@ -1 +1 @@\n-# 旧\n+# 报告\n`;

function state(): TransportState {
  const parts: TransportMessagePart[] = [
    toolCallPart("edit", "edit_file", {
      status: "completed", args: { path: FILE },
      displayData: { kind: "file-changes", changes: [{ workspacePath: FILE, absolutePath: ABSOLUTE, status: "modified", insertions: 1, deletions: 1, patch: PATCH }] },
    }),
    {
      type: "tool-call", toolCallId: "present", toolName: "present_deliverables", presentation: "quiet",
      args: { items: [{ target: ABSOLUTE }] }, status: "completed", awaitingUser: false, deliverables: [DELIVERABLE],
    },
    { type: "text", text: "报告见 [报告链接](docs/report.md)。", status: "completed", finalReply: true },
  ];
  const base = completedState(1, { id: "u-1", parts: [{ type: "text", text: `请改 <ref path="${FILE}" /> 这份`, status: "completed" }] }, parts);
  return { ...base, activity: { ...base.activity!, launch: LAUNCH } };
}

const entry = (path: string, kind: "file" | "directory") => ({ path, name: path.split("/").at(-1), kind, symlink: false, hint: null });

/** 工作区文件接口：根目录下一个 `docs`，`docs` 里一个 `report.md`。 */
async function routeFiles(page: Page) {
  await page.route(/\/workspaces\/\d+\/files\//, async (route) => {
    const url = new URL(route.request().url());
    const operation = url.pathname.split("/").at(-1);
    const path = url.searchParams.get("path") ?? "";
    if (operation === "directory") {
      const entries = path === "" ? [entry("docs", "directory")] : path === "docs" ? [entry(FILE, "file")] : [];
      return route.fulfill({ json: { path, entries, next_cursor: null, total: entries.length } });
    }
    if (operation === "entry") return route.fulfill({ json: entry(path, path === "docs" ? "directory" : "file") });
    if (operation === "info") {
      if (path !== FILE) return route.fulfill({ status: 404, json: { detail: { code: "FILE_NOT_FOUND", message: "文件不存在" } } });
      return route.fulfill({ json: { path, name: "report.md", root_path: ROOT, size: 120, modified_ns: 1, version: "v1", kind: "markdown", mime: "text/markdown", width: null, height: null } });
    }
    if (operation === "text") return route.fulfill({ json: { text: "# 报告\n\n正文", offset: 0, next_offset: null, size: 12, version: "v1" } });
    if (operation === "watch") return route.fulfill({ contentType: "application/x-ndjson", body: '{"type":"ready","polling":false}\n' });
    return route.fulfill({ status: 404, json: { detail: "not found" } });
  });
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "矩阵" } });
  await seedState(request, SESSION_ID, state());
  await installFakeDesktopHost(page, { platform: "darwin" });
  await routeFiles(page);
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
});

/** 一个打开的菜单按分隔线切成的组：每项取第一行文字（置灰原因写在第二行）。 */
type MenuShape = string[][];

async function openMenuShape(page: Page): Promise<MenuShape> {
  const menu = page.getByRole("menu").last();
  await expect(menu).toBeVisible();
  return menu.evaluate((root) => {
    const groups: string[][] = [[]];
    for (const node of root.querySelectorAll('[role="menuitem"], [role="separator"], [role="menuitemcheckbox"]')) {
      if (node.getAttribute("role") === "separator") groups.push([]);
      else groups.at(-1)!.push((node as HTMLElement).innerText.split("\n")[0]!.trim());
    }
    return groups.filter((group) => group.length > 0);
  });
}

/** 子菜单里的项（悬停打开）。 */
async function submenu(page: Page, name: string): Promise<string[]> {
  // 子菜单的触发项带 aria-haspopup；消息层里同名的「复制」（复制整条消息）不是它。
  await page.getByRole("menu").first().locator('[role="menuitem"][aria-haspopup="menu"]').filter({ hasText: new RegExp(`^${name}$`) })
    .hover({ timeout: 3000 }).catch(() => null);
  await page.getByRole("menu").nth(1).waitFor({ timeout: 2000 }).catch(() => null);
  if (await page.getByRole("menu").count() < 2) return [`<没有「${name}」子菜单>`];
  const sub = page.getByRole("menu").nth(1);
  await expect(sub).toBeVisible();
  const items = await sub.getByRole("menuitem").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).innerText.split("\n")[0]!.trim()));
  return items;
}

type Surface = { name: string; shape: MenuShape; copy: string[]; openWith: string[] };

/** 对象层：前两组（添加到对话 | 复制 · 另存为 · 打开方式 · 在 X 中显示）；之后的组属于调用方层（消息、忽略……）。 */
const objectLayer = (shape: MenuShape) => shape.slice(0, 2);

async function closeMenus(page: Page) {
  for (let index = 0; index < 3 && await page.getByRole("menu").count(); index++) await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
}

async function capture(page: Page, name: string, open: () => Promise<void>): Promise<Surface> {
  await open();
  const shape = await openMenuShape(page);
  const copy = await submenu(page, "复制");
  await closeMenus(page);
  let openWith: string[] = [];
  if (shape.flat().includes("打开方式")) {
    await open();
    openWith = await submenu(page, "打开方式");
    await closeMenus(page);
  }
  return { name, shape, copy, openWith };
}

async function expandEditCall(page: Page): Promise<Locator> {
  const process = page.locator('[data-slot="process-head"]');
  if (await process.count() && await process.getAttribute("aria-expanded") === "false") await process.click();
  const head = page.locator('[data-slot="activity-head"]');
  if (await head.count() && await head.first().getAttribute("aria-expanded") === "false") await head.first().click();
  const call = page.locator('[data-tool-call-id="edit"]');
  const row = call.locator('[data-slot="call-row"]');
  if (await row.getAttribute("aria-expanded") === "false") await row.click();
  return call;
}

test("同一工作区文件在八处的对象菜单：项与顺序一致（只允许打开类差异）", async ({ page }) => {
  const surfaces: Surface[] = [];
  const capsule = page.locator('[data-slot="deliverable-capsule"]').filter({ hasText: "report.md" });
  const aside = page.getByRole("region", { name: "产出" }).locator("li").filter({ hasText: "report.md" });
  await expect(capsule).toBeVisible();
  await expect(aside).toBeVisible();

  surfaces.push(await capture(page, "交付胶囊「⋯」", async () => {
    await capsule.hover();
    await capsule.getByRole("button", { name: "更多操作 report.md" }).click();
  }));
  surfaces.push(await capture(page, "交付胶囊右键", () => capsule.click({ button: "right" })));
  surfaces.push(await capture(page, "产出侧栏「⋯」", async () => {
    await aside.hover();
    await aside.getByRole("button", { name: "更多操作 report.md" }).click();
  }));
  surfaces.push(await capture(page, "产出侧栏右键", () => aside.locator('[data-slot="aside-output"]').click({ button: "right" })));
  surfaces.push(await capture(page, "<ref> 胶囊右键", () => page.locator('[data-role="user"] [data-workspace-reference]').click({ button: "right" })));
  surfaces.push(await capture(page, "回复链接右键", () => page.getByRole("link", { name: "报告链接" }).click({ button: "right" })));
  const changes = page.locator('[data-slot="changes-card"]');
  surfaces.push(await capture(page, "回合改动卡右键", () => changes.getByRole("button", { name: /report\.md/ }).first().click({ button: "right" })));
  const call = await expandEditCall(page);
  surfaces.push(await capture(page, "文件变更展开体路径右键", () => call.locator(`button[title="打开 ${FILE}"]`).click({ button: "right" })));

  const files = await openWorkspaceFiles(page);
  const tree = files.getByTestId("workspace-file-tree");
  await tree.getByRole("button", { name: "展开目录 docs", exact: true }).click();
  await expect(tree.getByText("report.md", { exact: true })).toBeVisible();
  surfaces.push(await capture(page, "文件树右键", () => tree.locator(`[data-file-path="${FILE}"]`).click({ button: "right" })));
  await tree.getByText("report.md", { exact: true }).click();
  const path = files.getByRole("navigation", { name: "文件路径" });
  surfaces.push(await capture(page, "路径导航文件段", () => path.getByRole("button", { name: `文件路径 ${FILE}`, exact: true }).click()));

  writeFileSync(test.info().outputPath("matrix.json"), JSON.stringify(surfaces, null, 2));
  // 基准：产出侧栏（已有用例钉住的那一份）。
  const reference = surfaces.find((surface) => surface.name === "产出侧栏右键")!;
  const mismatches: string[] = [];
  for (const surface of surfaces) {
    // 「⋯」与右键菜单若有「打开」首项，去掉后再比（允许的差异）。
    const layer = objectLayer(surface.shape[0]?.[0] === "打开" ? surface.shape.slice(1) : surface.shape);
    if (JSON.stringify(layer) !== JSON.stringify(objectLayer(reference.shape)))
      mismatches.push(`${surface.name} 顶层：${JSON.stringify(layer)}`);
    if (JSON.stringify(surface.copy) !== JSON.stringify(reference.copy)) mismatches.push(`${surface.name} 复制▸：${JSON.stringify(surface.copy)}`);
    const openWith = surface.openWith.filter((item) => item !== "在文件浏览器中打开");
    if (JSON.stringify(openWith) !== JSON.stringify(reference.openWith.filter((item) => item !== "在文件浏览器中打开")))
      mismatches.push(`${surface.name} 打开方式▸：${JSON.stringify(surface.openWith)}`);
  }
  expect(objectLayer(reference.shape)).toEqual([["添加到对话"], ["复制", "另存为", "打开方式", "在访达中显示"]]);
  expect(reference.copy).toEqual(["文件本身", "绝对路径", "相对路径", "文件名"]);
  expect(mismatches, JSON.stringify(surfaces, null, 1)).toEqual([]);
});

async function dragResults(page: Page, sources: [string, Locator][]): Promise<Record<string, unknown>> {
  const drags = async () => (await fakeBrowserCalls(page)).filter((call) => call.method === "files.startDrag").map((call) => call.args[0]);
  const result: Record<string, unknown> = {};
  for (const [name, locator] of sources) {
    const before = (await drags()).length;
    await locator.dispatchEvent("dragstart");
    await page.waitForTimeout(100);
    const after = await drags();
    result[name] = after.length > before ? after.at(-1) : "未发起系统拖动";
  }
  return result;
}

// 用户故事：同一个文件从哪里拖到访达，宿主收到的都是它的绝对路径。
test("矩阵各处拖出的都是同一个绝对路径（胶囊、侧栏、改动卡）", async ({ page }) => {
  const sources: [string, Locator][] = [
    ["交付胶囊", page.locator('[data-slot="deliverable-capsule"]').filter({ hasText: "report.md" })],
    ["<ref> 胶囊", page.locator('[data-role="user"] [data-workspace-reference]')],
    ["回合改动卡", page.locator('[data-slot="changes-card"]').getByRole("button", { name: /report\.md/ }).first()],
    ["产出侧栏", page.getByRole("region", { name: "产出" }).locator("li").filter({ hasText: "report.md" })],
  ];
  expect(await dragResults(page, sources)).toEqual(Object.fromEntries(sources.map(([name]) => [name, [ABSOLUTE]])));
});

// 用户故事：回复里的文件链接与其他各处是同一个对象（右键菜单完全一致），拖到访达也该得到这个文件。
// 缺陷：链接登记了对象却没接拖动（components/links/markdown-links.tsx 只有 `objectTargetRef`，没有 `useObjectDrag`），
// 拖出的是浏览器默认的链接地址，宿主收不到 `files.startDrag`。
test("回复里的工作区文件链接拖出：与其他各处一样交给宿主系统拖动", async ({ page }) => {
  const sources: [string, Locator][] = [["回复链接", page.getByRole("link", { name: "报告链接" })]];
  expect(await dragResults(page, sources)).toEqual({ 回复链接: [ABSOLUTE] });
});
