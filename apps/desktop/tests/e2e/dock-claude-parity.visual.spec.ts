import fs from "node:fs";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import {
  EMPTY_TITLE, FIXED_NOW, REVIEWER_LABEL, addDockContent, browserTab, dockAdd, dockMaximize, dockPanel, dockTab,
  openBoardChild, openDock, openDockFiles, seedDockFixture, sessionRow, type DockFixtureOptions,
} from "./dock-fixtures";

/**
 * 右侧停靠区与 Claude 桌面版截图的对照册（方案 §5.4）：每张 Claude 图（`docs/plan/assets/claude-side-panel/claude-*.png`，
 * @2x）生成一张同态 Cosir 图，另加暗色、悬停 ×、键盘焦点环，并输出左右并排的对照页 `dock-parity/index.html`。
 * **还不是基线比对**（没有 `toHaveScreenshot`）：确认对照图后再录基线。
 *
 *   npm run test:e2e:visual -- dock-claude-parity
 *
 * 图片与对照页在 `test-results/slot-<N>-visual/dock-parity/`（Playwright 每次运行开始时清空）；设 `COSIR_WRITE_PARITY=1` 时另写进文档目录的 `cosir-after-<名称>.png`。
 * 视口与 Claude 截图同为 1512×1000 @2x，面板宽 757（与截图同宽）。
 */

const CLAUDE_ASSETS = path.resolve(__dirname, "../../../../docs/plan/assets/claude-side-panel");

test.use({ viewport: { width: 1512, height: 1000 }, deviceScaleFactor: 2 });

type Shot = { name: string; claude: string | null; note: string };

/** 全部截图放在本次运行输出目录下的同一个文件夹（不按用例分），对照页才能一起引用。 */
const parityDir = () => path.join(test.info().project.outputDir, "dock-parity");

async function start(page: Page, request: Parameters<typeof seedDockFixture>[1], options: DockFixtureOptions = {}) {
  await seedDockFixture(page, request, { platform: "darwin", dockWidth: 757, ...options });
  await page.clock.setFixedTime(new Date(FIXED_NOW));
  await page.goto("/sessions/42");
  await expect(page.getByRole("main")).toBeVisible();
}

/** 截图前让焦点离开、鼠标移开（悬停与焦点用例自己控制），并核对外观。 */
async function settle(page: Page, theme: "light" | "dark", { keepPointer = false, keepFocus = false } = {}) {
  if (!keepFocus) await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  if (!keepPointer) await page.mouse.move(0, 0);
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /dark/ : /^(?!.*dark)/);
}

/**
 * 截一张：`area` 为 panel 时只截停靠区（菜单经 Portal 挂在外面，菜单打开时把菜单也框进来），window 时截整窗。
 * `claude` 是对照的 Claude 图名（不含前缀与扩展名），没有对照时为 null。
 */
async function capture(page: Page, name: string, { claude, note, area = "panel", theme = "light", keepPointer = false, keepFocus = false }: {
  claude: string | null; note: string; area?: "panel" | "window"; theme?: "light" | "dark"; keepPointer?: boolean; keepFocus?: boolean;
}) {
  await settle(page, theme, { keepPointer, keepFocus });
  let clip: { x: number; y: number; width: number; height: number } | undefined;
  if (area === "panel") {
    const panel = (await dockPanel(page).boundingBox())!;
    const menu = page.getByRole("menu");
    const menuBox = await menu.isVisible() ? await menu.boundingBox() : null;
    const left = Math.min(panel.x, menuBox?.x ?? panel.x);
    clip = { x: left, y: panel.y, width: panel.x + panel.width - left, height: panel.height };
  }
  const dir = parityDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.png`);
  await page.screenshot({ path: file, clip, animations: "disabled", caret: "hide" });
  if (process.env.COSIR_WRITE_PARITY === "1") fs.copyFileSync(file, path.join(CLAUDE_ASSETS, `cosir-after-${name}.png`));
  recordShot(dir, { name, claude, note });
}

/**
 * 记进清单并重写对照页：每截一张就重写一次，某个用例失败（worker 重启）也不丢前面已截的。Claude 图复制进同一目录，
 * 对照页随测试结果一起移动、上传也能看。
 */
function recordShot(dir: string, shot: Shot) {
  const manifest = path.join(dir, "manifest.json");
  const shots: Shot[] = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) as Shot[] : [];
  const next = [...shots.filter((item) => item.name !== shot.name), shot];
  fs.writeFileSync(manifest, JSON.stringify(next, null, 2));
  const rows = next.map(({ name, claude, note }) => {
    let claudeCell = "<td class=\"none\">Claude 没有对应截图</td>";
    if (claude) {
      const source = path.join(CLAUDE_ASSETS, `${claude}.png`);
      if (fs.existsSync(source)) fs.copyFileSync(source, path.join(dir, `${claude}.png`));
      claudeCell = `<td><img src="${claude}.png" alt="Claude ${claude}"></td>`;
    }
    return `<tr><th colspan="2">${name} · ${note}</th></tr><tr>${claudeCell}<td><img src="${name}.png" alt="Cosir ${name}"></td></tr>`;
  });
  fs.writeFileSync(path.join(dir, "index.html"), `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>停靠区对照：Claude ｜ Cosir</title>
<style>
  body { font: 14px system-ui, sans-serif; margin: 24px; color: #222; }
  table { border-collapse: collapse; width: 100%; }
  th { text-align: left; padding: 16px 0 8px; font-weight: 600; }
  td { width: 50%; vertical-align: top; padding: 4px; }
  td.none { color: #888; }
  img { width: 100%; height: auto; border: 1px solid #ddd; }
</style></head>
<body><h1>右侧停靠区：Claude（左） ｜ Cosir（右）</h1><table>${rows.join("\n")}</table></body></html>`);
}

/* ---------- 与 Claude 图一一对应的 8 个状态 ---------- */

test("对照：看板 → 子 Agent 长内容详情（面板 740 宽）", async ({ page, request }) => {
  await start(page, request, { dockWidth: 740 });
  await openBoardChild(page, REVIEWER_LABEL);
  await capture(page, "background-task-detail", { claude: "claude-background-task-detail", note: "看板 → 子 Agent 长内容详情" });
});

test("对照：没有标签时展开面板（选择页）", async ({ page, request }) => {
  await start(page, request);
  await openDock(page);
  await capture(page, "panel-picker", { claude: "claude-panel-picker", note: "没有标签时的选择页" });
});

test("对照：「文件」已开，+ 菜单打开", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  // 等「文件」的内容（懒加载）画出来再开菜单，否则截到的是空白内容区。
  await expect(page.getByRole("tree", { name: "工作区文件目录" })).toBeVisible();
  await dockAdd(page).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await capture(page, "new-tab-menu", { claude: "claude-new-tab-menu", note: "+ 菜单" });
});

test("对照：「文件」加空白网页标签，地址栏聚焦", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await addDockContent(page, "浏览器");
  await expect(page.getByRole("textbox", { name: "网址" })).toBeFocused();
  await capture(page, "browser", { claude: "claude-browser", note: "空白网页，地址栏聚焦", keepFocus: true });
});

test("对照：网页加「文件」激活，树展开、无打开文件", async ({ page, request }) => {
  await start(page, request, { browserTabs: [browserTab("t1", { title: "Example Domain", url: "https://example.com" })] });
  await openDock(page);
  await dockTab(page, "Example Domain").click();
  await openDockFiles(page);
  await page.getByRole("tree", { name: "工作区文件目录" }).getByRole("button", { name: "展开目录 docs" }).click();
  await capture(page, "files", { claude: "claude-files", note: "文件树展开、未打开文件" });
});

test("对照：网页、文件、后台任务（只有已结束分组）激活；再铺满", async ({ page, request }) => {
  await start(page, request, { board: "ended", browserTabs: [browserTab("t1", { title: "Example Domain", url: "https://example.com" })] });
  await openDock(page);
  await dockTab(page, "Example Domain").click();
  await openDockFiles(page);
  await addDockContent(page, "后台任务");
  await capture(page, "background-tasks", { claude: "claude-background-tasks", note: "后台任务列表（只有已结束）" });
  await dockMaximize(page).click();
  await expect(page.getByRole("main")).toBeHidden();
  await capture(page, "expanded", { claude: "claude-expanded", note: "上一状态铺满（整窗）", area: "window" });
});

test("对照：切到空会话（整窗）", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await sessionRow(page, EMPTY_TITLE).click();
  await expect(page.locator('[data-slot="dock-content-picker"]')).toBeVisible();
  await capture(page, "session-picker", { claude: "claude-session-picker", note: "切到空会话：选择页（整窗）", area: "window" });
});

/* ---------- 暗色、悬停 ×、焦点环 ---------- */

test("暗色：选择页、子 Agent 详情、铺满", async ({ page, request }) => {
  await start(page, request, { theme: "dark" });
  await openDock(page);
  await capture(page, "dark-panel-picker", { claude: "claude-panel-picker", note: "暗色 · 选择页", theme: "dark" });
  await openBoardChild(page, REVIEWER_LABEL);
  await capture(page, "dark-background-task-detail", { claude: "claude-background-task-detail", note: "暗色 · 子 Agent 详情", theme: "dark" });
  await dockMaximize(page).click();
  await capture(page, "dark-expanded", { claude: "claude-expanded", note: "暗色 · 铺满（整窗）", area: "window", theme: "dark" });
});

test("交互态：悬停未选中标签出现 ×；键盘焦点环", async ({ page, request }) => {
  await start(page, request);
  await openDockFiles(page);
  await addDockContent(page, "后台任务");
  await settle(page, "light");
  await dockTab(page, "文件").hover();
  await expect(page.getByRole("button", { name: "关闭 文件", exact: true })).toBeVisible();
  await capture(page, "hover-tab-close", { claude: null, note: "悬停未选中标签：× 出现、宽度不变", keepPointer: true });

  await page.mouse.move(0, 0);
  // 从头部之前的元素按 Tab 进入标签条，焦点环由键盘触发（:focus-visible）。
  await dockTab(page, "文件").focus();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Tab");
  await expect(dockTab(page, "文件")).toBeFocused();
  await capture(page, "focus-ring", { claude: null, note: "键盘焦点环（标签）", keepFocus: true });
});
