import { expect, test, type Locator, type Page } from "@playwright/test";

import type { BrowserState, BrowserTabSummary } from "@/electron/shared/host-contract";
import type { TransportMessagePart, TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN } from "./e2e-env";
import { fakeBrowserCalls, installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 对抗测试 · 面板与本机文件（方案「行为账 · 有意改变」第 4、6、7 条）：
 * - 工作区外的同一个本机文件出现在下载条、已发送消息的 `<file>` 胶囊、产出侧栏时，对象菜单的项、顺序与「复制」子菜单一致；
 * - 摘录条与已发送消息里引文块的出处可以点回原处（文件进文件浏览器）。
 */
const SESSION_ID = 100;
const LOCAL = "/ws/.cosir/downloads/report.pdf";
const LAUNCH = { modelConfigId: "demo/demo-model", reasoningEffort: null };

const TAB: BrowserTabSummary = {
  tabId: "t1", sessionId: SESSION_ID, displaySessionId: SESSION_ID, createdBy: "agent", openerId: null,
  url: "https://example.com/t1", title: "甲的页面", loading: false, crashed: false, dialog: null, agentBusy: false, operation: null,
};
const BROWSER: BrowserState = {
  tabs: [TAB],
  downloads: [{ id: "d1", sessionId: SESSION_ID, displaySessionId: SESSION_ID, tabId: "t1", filename: "report.pdf", path: LOCAL, state: "completed", stalled: false, receivedBytes: 10, totalBytes: 10 }],
};

function state(userText: string): TransportState {
  const deliverable = { type: "file", key: LOCAL, caption: null, workspacePath: null, absolutePath: LOCAL, kind: "pdf", size: 10, width: null, height: null } as const;
  const parts: TransportMessagePart[] = [
    { type: "tool-call", toolCallId: "present", toolName: "present_deliverables", presentation: "quiet", args: { items: [{ target: LOCAL }] }, status: "completed", awaitingUser: false, deliverables: [deliverable] },
    { type: "text", text: "好的。", status: "completed", finalReply: true },
  ];
  const base = completedState(1, { id: "u-1", parts: [{ type: "text", text: userText, status: "completed" }] }, parts);
  return { ...base, activity: { ...base.activity!, launch: LAUNCH } };
}

async function open(page: Page, userText: string) {
  await seedState(page.request, SESSION_ID, state(userText));
  await installFakeDesktopHost(page, { platform: "darwin", browser: { state: BROWSER } });
  await stubWorkspaceFiles(page, { files: { [LOCAL]: { size: 10 }, "docs/report.md": { size: 40 } } });
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "面板" } });
});

const menu = (page: Page) => page.getByRole("menu");

/** 打开的菜单按分隔线切成的组，取前两组（对象层）。 */
async function objectLayer(page: Page): Promise<string[][]> {
  await expect(menu(page).first()).toBeVisible();
  const groups = await menu(page).first().evaluate((root) => {
    const result: string[][] = [[]];
    for (const node of root.querySelectorAll('[role="menuitem"], [role="separator"]')) {
      if (node.getAttribute("role") === "separator") result.push([]);
      else result.at(-1)!.push((node as HTMLElement).innerText.split("\n")[0]!.trim());
    }
    return result.filter((group) => group.length > 0);
  });
  return groups.slice(0, 2);
}

async function copySubmenu(page: Page): Promise<string[]> {
  await menu(page).first().locator('[role="menuitem"][aria-haspopup="menu"]').filter({ hasText: /^复制$/ }).hover();
  await expect(menu(page)).toHaveCount(2);
  return menu(page).nth(1).getByRole("menuitem").evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).innerText.split("\n")[0]!.trim()));
}

async function closeMenus(page: Page) {
  for (let index = 0; index < 3 && await menu(page).count(); index++) await page.keyboard.press("Escape");
  await expect(menu(page)).toHaveCount(0);
}

// 用户故事：浏览器下载的文件、Agent 交付的同一个工作区外文件、我发消息时附上的同一个文件——在哪里右键都是同一组动作。
test("工作区外本机文件：下载条、产出侧栏、<file> 胶囊的对象菜单与复制子菜单一致", async ({ page }) => {
  await open(page, `看看 <file path="${LOCAL}" />`);
  const surfaces: { name: string; layer: string[][]; copy: string[] }[] = [];
  const capture = async (name: string, openMenu: () => Promise<void>) => {
    await openMenu();
    const layer = await objectLayer(page);
    const copy = await copySubmenu(page);
    await closeMenus(page);
    surfaces.push({ name, layer, copy });
  };
  const capsule = page.locator('[data-role="user"] [data-object-target]').filter({ hasText: "report.pdf" });
  await capture("<file> 胶囊右键", () => capsule.click({ button: "right" }));
  const aside: Locator = page.getByRole("region", { name: "产出" }).locator("li").filter({ hasText: "report.pdf" });
  await capture("产出侧栏右键", () => aside.locator('[data-slot="aside-output"]').click({ button: "right" }));
  await capture("交付胶囊「⋯」", async () => {
    const deliverable = page.locator('[data-slot="deliverable-capsule"]').filter({ hasText: "report.pdf" });
    await deliverable.hover();
    await deliverable.getByRole("button", { name: "更多操作 report.pdf" }).click();
  });

  await page.getByRole("button", { name: "打开右侧面板" }).click();
  await page.getByRole("tablist", { name: "右侧面板标签" }).getByRole("tab", { name: "甲的页面" }).click();
  const bar = page.getByRole("region", { name: "下载" });
  await expect(bar).toContainText("report.pdf");
  await capture("下载条「⋯」", async () => {
    await bar.getByText("report.pdf").hover();
    await bar.getByRole("button", { name: "更多操作 report.pdf" }).click();
  });
  await capture("下载条右键", () => bar.getByRole("button", { name: "打开 report.pdf" }).click({ button: "right" }));

  const expected = { layer: [["添加到对话"], ["复制", "另存为", "打开方式", "在访达中显示"]], copy: ["文件本身", "绝对路径", "文件名"] };
  expect(surfaces).toEqual(surfaces.map(({ name }) => ({ name, ...expected })));
});

// 用户故事：下载条上的文件「添加到对话」，进的是工作区外文件的 `<file>` 胶囊（指向落盘路径），而不是网址或文件名。
test("下载条的文件添加到对话：输入框里是指向落盘路径的本机文件胶囊", async ({ page }) => {
  await open(page, "你好");
  await page.getByRole("button", { name: "打开右侧面板" }).click();
  await page.getByRole("tablist", { name: "右侧面板标签" }).getByRole("tab", { name: "甲的页面" }).click();
  const bar = page.getByRole("region", { name: "下载" });
  await bar.getByRole("button", { name: "打开 report.pdf" }).click({ button: "right" });
  await menu(page).getByRole("menuitem", { name: "添加到对话", exact: true }).click();
  const input = page.getByLabel("消息输入", { exact: true });
  await expect(input.locator('[data-capsule-kind="file"]')).toContainText("report.pdf");
  await input.click();
  const request = page.waitForRequest((req) => req.url().endsWith(`/sessions/${SESSION_ID}/messages`) && req.method() === "POST");
  await page.keyboard.insertText("看这个");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const text = ((await request).postDataJSON() as { message: { parts: { text: string }[] } }).message.parts[0]!.text;
  expect(text).toContain(`<file path="${LOCAL}" />`);
  expect((await fakeBrowserCalls(page)).filter((call) => call.method.startsWith("files."))).toEqual([]);
});

// 用户故事：发出去的消息里引用了文件里的几行，点引文块的出处能回到那个文件；「再次编辑」后摘录条上的出处同样能点回去。
test("引文块与摘录条的文件出处可点回原处", async ({ page }) => {
  await open(page, '<quote path="docs/report.md" lines="2-3" text="第二行&#10;第三行" />\n这里为什么这样写');
  const bubble = page.locator('[data-role="user"]');
  const source = bubble.locator('[data-slot="quote-source"]');
  await expect(source).toContainText("report.md");
  await source.click();
  const files = page.getByTestId("workspace-files-surface");
  await expect(files.getByRole("navigation", { name: "文件路径" })).toContainText("report.md");

  await bubble.hover();
  await bubble.getByRole("button", { name: "再次编辑", exact: true }).click();
  const bar = page.locator('[data-slot="composer-quotes"] [data-quote-bar]');
  await expect(bar).toHaveCount(1);
  const barSource = bar.locator('[data-slot="quote-source"]');
  await expect(barSource).toContainText("report.md");
  await expect(barSource).toHaveAttribute("title", /docs\/report\.md/);
});
