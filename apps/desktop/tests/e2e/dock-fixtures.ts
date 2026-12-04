import { expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import type { BrowserState, BrowserTabSummary, HostPlatform } from "@/electron/shared/host-contract";
import type { BackgroundCommandEntry, TransportMessage, TransportMessagePart } from "@/lib/assistant/contract";
import { activity, assistantMessage, outcome, transportState, userMessage } from "../unit/transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { installFakeDesktopHost } from "./fake-desktop-host";
import { completedState, seedState } from "./transport-fixtures";
import { stubWorkspaceFiles } from "./workspace-files-stubs";

/**
 * 右侧停靠区（`components/dock/`）的 E2E 夹具：一个带看板、两个子 Agent、一次配置提议的主会话，一个空会话，
 * 以及停靠区的常用定位与「不重挂」「滚动位置」探针。选择器以共享契约的「界面约定」为准。
 *
 * 时间戳全部固定（截图稳定）；运行中条目的耗时按页面时钟算，截图用例另用 `page.clock.setFixedTime(FIXED_NOW)`。
 */

export const WORKSPACE_ID = 7;
/** 测试服务唯一的工作区（`test-server.mjs` 的 `workspaces`）。 */
export const WORKSPACE_NAME = "demo";
export const MAIN_SESSION = 42;
export const MAIN_TITLE = "停靠区演示";
export const EMPTY_SESSION = 43;
export const EMPTY_TITLE = "空会话";
/** 已完成、过程很长（60 条消息）的子 Agent。 */
export const REVIEWER_SESSION = 501;
export const REVIEWER_LABEL = "审查代码";
/** 失败的子 Agent。 */
export const TESTER_SESSION = 502;
export const TESTER_LABEL = "检查测试";
export const PROPOSAL_CALL = "proposal-review";
export const PROPOSAL_TITLE = "接入审查 Agent";
/** 提议标签的文字（契约：「配置变更 · {标题}」）。 */
export const PROPOSAL_TAB = `配置变更 · ${PROPOSAL_TITLE}`;
export const FIXED_NOW = "2026-10-28T08:30:00.000Z";

const T0 = "2026-10-28T08:00:00.000Z";
const T_END = "2026-10-28T08:12:00.000Z";

/** 停靠区标签键（与 `lib/dock/dock-tab.ts` 一致；e2e 不 import 应用模块的值，只在这里写一次）。 */
export const DOCK_KEYS = {
  files: "workspace-files",
  board: "background-tasks",
  proposal: (toolCallId: string) => `configuration-proposal:${toolCallId}`,
  browser: (tabId: string) => `browser-tab:${tabId}`,
} as const;

/* ---------- 种入 ---------- */

type CommandSeed = { toolCallId: string; label: string; status: BackgroundCommandEntry["status"] };

const RUNNING_COMMAND: CommandSeed = { toolCallId: "call-dev", label: "npm run dev", status: "running" };
const ENDED_COMMANDS: CommandSeed[] = [
  { toolCallId: "call-test", label: "npm test", status: "completed" },
  { toolCallId: "call-watch", label: "make watch", status: "cancelled" },
];

export type DockFixtureOptions = {
  /** `ended`：看板只有已结束分组（没有运行中的命令）。 */
  board?: "mixed" | "ended";
  /** 再多种 N 条已结束命令，让看板列表能滚动。 */
  extraEndedCommands?: number;
  /** 宿主里此刻的浏览器标签（缺省没有）。 */
  browserTabs?: BrowserTabSummary[];
  platform?: HostPlatform;
  theme?: "light" | "dark";
  /** 停靠区宽度偏好（`cosir:layout.dockWidth`）；不给用默认。 */
  dockWidth?: number;
  /** 工作区根目录下的目录名（文件树内容）；缺省 80 个，树能滚动。 */
  rootDirectories?: string[];
};

function commandSeeds({ board = "mixed", extraEndedCommands = 0 }: DockFixtureOptions): CommandSeed[] {
  const extra = Array.from({ length: extraEndedCommands }, (_, index): CommandSeed => ({
    toolCallId: `call-step-${index + 1}`, label: `构建步骤 ${String(index + 1).padStart(2, "0")}`, status: "completed",
  }));
  return [...(board === "mixed" ? [RUNNING_COMMAND] : []), ...ENDED_COMMANDS, ...extra];
}

function commandPart({ toolCallId, label, status }: CommandSeed): TransportMessagePart {
  const ended = status !== "running";
  return {
    presentation: "activity", type: "tool-call", awaitingUser: false, toolCallId, toolName: "execute_terminal",
    args: { command: label, intent: label }, status: ended ? (status === "cancelled" ? "cancelled" : "completed") : "pending",
    background: { label, startedAt: T0, endedAt: ended ? T_END : null },
    ...(ended ? { displayData: { kind: "terminal-result", command: label, workdir: "/demo" } } : {}),
  } as TransportMessagePart;
}

function commandEntry({ toolCallId, label, status }: CommandSeed): BackgroundCommandEntry {
  return {
    kind: "command", turn: 1, inherited: false, sessionId: null, outstanding: null, subtasks: null,
    toolCallId, label, status, startedAt: T0, endedAt: status === "running" ? null : T_END,
  };
}

function delegationPart(toolCallId: string, title: string, childSessionId: number): TransportMessagePart {
  return {
    presentation: "standalone", type: "tool-call", awaitingUser: false, toolCallId, toolName: "delegate_task", status: "completed",
    args: { child_agent_id: `delegate_${childSessionId}`, agent_name: title, message: `请${title}` },
    displayData: { kind: "delegation-result", title, role: "Reviewer", child_session_id: childSessionId },
  } as TransportMessagePart;
}

/** 配置提议（子 Agent 条目）：提议卡在主会话回复里，「在面板中审阅」开出它的顶层标签。 */
function proposalPart(): TransportMessagePart {
  return {
    presentation: "standalone", type: "tool-call", awaitingUser: false, toolCallId: PROPOSAL_CALL, toolName: "propose_configuration", status: "completed", args: {},
    displayData: {
      kind: "configuration-proposal", title: PROPOSAL_TITLE, secrets: [],
      items: [{ id: "i1", type: "agent", action: "add", scope: "workspace", target: "reviewer", payload: {
        agent_id: "reviewer", role: "审查", description: "按项目规则审查改动", system_prompt: "检查代码", allowed_tool_groups: null, max_steps: null, model_config_id: null,
      }, preview: {}, secret_slots: [] }],
    },
  } as TransportMessagePart;
}

function mainState(options: DockFixtureOptions) {
  return completedState(1, { id: "user-main", parts: [{ type: "text", text: "把改动审一遍，顺便把测试和开发服务器跑起来" }] }, [
    delegationPart("delegate-review", REVIEWER_LABEL, REVIEWER_SESSION),
    delegationPart("delegate-test", TESTER_LABEL, TESTER_SESSION),
    ...commandSeeds(options).map(commandPart),
    proposalPart(),
    { type: "text", text: "两个子 Agent 已开工，命令在后台跑；另外提议新增一个审查子 Agent。", finalReply: true } as TransportMessagePart,
  ]);
}

const PARAGRAPH = "这一段是子 Agent 的阅读内容：逐个文件核对改动与项目规则，记下需要修改的位置、理由和建议的写法，便于之后逐条处理。";

/** 子 Agent「审查代码」的过程：30 个回合、60 条消息，详情能滚动。 */
function longChildState() {
  const messages: TransportMessage[] = [];
  for (let turn = 1; turn <= 30; turn += 1) {
    messages.push(userMessage(`review-user-${turn}`, turn, turn === 1 ? "请审查当前改动" : `继续第 ${turn} 部分`));
    messages.push(assistantMessage(`assistant-turn-${turn}`, turn, [
      { type: "text", text: `### 第 ${turn} 部分\n\n${PARAGRAPH}\n\n${PARAGRAPH}`, finalReply: true } as TransportMessagePart,
    ], outcome("completed")));
  }
  return transportState({ title: REVIEWER_LABEL, messages, activity: activity(30, "completed", { endReason: "end", startedAt: T0 }) });
}

function failedChildState() {
  const error = { code: "model_request_failed", message: "模型请求失败" };
  return transportState({
    title: TESTER_LABEL,
    messages: [
      userMessage("test-user-1", 1, "请检查相关测试"),
      assistantMessage("assistant-turn-1", 1, [{ type: "text", text: "测试目录不存在，无法继续。" } as TransportMessagePart], outcome("failed", { error })),
    ],
    activity: activity(1, "failed", { error, startedAt: T0 }),
  });
}

async function seedSession(request: APIRequestContext, sessionId: number, title: string) {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId, title } });
}

/** 浏览器标签：缺省是主会话里 Agent 开的、已加载完的网页。 */
export function browserTab(tabId: string, overrides: Partial<BrowserTabSummary> = {}): BrowserTabSummary {
  return {
    tabId, sessionId: MAIN_SESSION, displaySessionId: MAIN_SESSION, createdBy: "agent", openerId: null,
    url: `https://example.com/${tabId}`, title: `页面 ${tabId}`, loading: false, crashed: false, dialog: null, agentBusy: false, operation: null,
    ...overrides,
  };
}

export const browserState = (tabs: BrowserTabSummary[]): BrowserState => ({ tabs, downloads: [] });

/** 缺省的根目录：80 个，文件树能滚动；`docs` 下另有两层。 */
const ROOT_DIRECTORIES = ["docs", "src", ...Array.from({ length: 78 }, (_, index) => `module-${String(index + 1).padStart(2, "0")}`)];

/**
 * 种入停靠区夹具并装好页面：内存服务里的会话与看板、宿主替身（浏览器 `live`：新开、关闭、导航会真正改状态并推送）、
 * 文件接口桩、`browser-context`，以及本地偏好（外观、宽度）。调用后再 `page.goto`。
 */
export async function seedDockFixture(page: Page, request: APIRequestContext, options: DockFixtureOptions = {}) {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await seedSession(request, MAIN_SESSION, MAIN_TITLE);
  await seedSession(request, EMPTY_SESSION, EMPTY_TITLE);
  // 子 Agent 只种对话状态、不进会话目录：它们由主会话的 delegate_task 派生（看板按调用投影），不是侧栏会话。
  await seedState(request, MAIN_SESSION, mainState(options));
  await seedState(request, EMPTY_SESSION, transportState({ title: EMPTY_TITLE }));
  await seedState(request, REVIEWER_SESSION, longChildState());
  await seedState(request, TESTER_SESSION, failedChildState());
  await request.post(`${API_ORIGIN}/__test__/seed-background-tasks`, {
    data: { sessionId: MAIN_SESSION, entries: commandSeeds(options).map(commandEntry), foregroundWaits: [] },
  });

  await installFakeDesktopHost(page, { browser: { state: browserState(options.browserTabs ?? []), live: true }, platform: options.platform ?? "linux" });
  await stubWorkspaceFiles(page, { directories: { "": options.rootDirectories ?? ROOT_DIRECTORIES, docs: ["guides", "api"], "docs/guides": ["setup"] } });
  await page.route("**/sessions/*/browser-context", (route) => {
    const sessionId = Number(new URL(route.request().url()).pathname.split("/")[2]);
    return route.fulfill({ json: { limits: { per_session: 8, total: 20 }, download_dir: "/tmp/cosir-downloads", display_session_id: sessionId } });
  });
  const layout = options.dockWidth === undefined ? null : { state: { sidebarCollapsed: false, sidebarWidth: 288, terminalPanelHeight: 320, dockWidth: options.dockWidth }, version: 0 };
  await page.addInitScript(({ theme, layout, workspaceId }) => {
    localStorage.clear();
    localStorage.setItem("cosir:last-workspace", JSON.stringify({ state: { workspaceId }, version: 0 }));
    localStorage.setItem("cosir:theme", JSON.stringify({ state: { preference: theme }, version: 0 }));
    if (layout) localStorage.setItem("cosir:layout", JSON.stringify(layout));
  }, { theme: options.theme ?? "light", layout, workspaceId: WORKSPACE_ID });
}

/** 把子 Agent「审查代码」的过程往后续写一条（模拟它还在更新），经长订阅推给正在看的详情。 */
export async function appendReviewerProgress(request: APIRequestContext, text: string) {
  const state = longChildState();
  const turn = 31;
  state.messages.push(userMessage(`review-user-${turn}`, turn, "再看一遍"));
  state.messages.push(assistantMessage(`assistant-turn-${turn}`, turn, [{ type: "text", text, finalReply: true } as TransportMessagePart], outcome("completed")));
  state.activity = activity(turn, "completed", { endReason: "end", startedAt: T0 });
  await seedState(request, REVIEWER_SESSION, state);
}

/**
 * toggleDock 的按键：应用按 `lib/platform.ts` 选键位，平台以宿主（替身的 `platform`）为准，没有宿主才看
 * `navigator.platform`，与运行测试的系统无关，所以从页面里按同一规则读。
 */
export async function toggleDockKeys(page: Page): Promise<string> {
  const mac = await page.evaluate(() => {
    const host = (window as unknown as { cosirHost?: { platform?: string } }).cosirHost;
    return host?.platform ? host.platform === "darwin" : /mac/i.test(navigator.platform || navigator.userAgent);
  });
  return mac ? "Meta+Alt+KeyB" : "Control+Shift+KeyB";
}

/* ---------- 定位 ---------- */

export const dockPanel = (page: Page) => page.getByRole("complementary", { name: "右侧面板" });
export const dockHeader = (page: Page) => page.locator('[data-slot="dock-header"]');
export const dockTabList = (page: Page) => page.getByRole("tablist", { name: "右侧面板标签" });
export const dockTab = (page: Page, name: string) => dockTabList(page).getByRole("tab", { name, exact: true });
export const dockTabs = (page: Page) => dockTabList(page).getByRole("tab");
export const dockContent = (page: Page, key: string) => page.locator(`[data-dock-content="${key}"]`);
export const dockPicker = (page: Page) => page.locator('[data-slot="dock-content-picker"]');
export const dockToggle = (page: Page) => page.getByRole("button", { name: "打开右侧面板", exact: true });
export const dockCollapse = (page: Page) => page.getByRole("button", { name: "收起右侧面板", exact: true });
export const dockMaximize = (page: Page) => page.getByRole("button", { name: "铺满右侧面板", exact: true });
export const dockRestore = (page: Page) => page.getByRole("button", { name: "显示会话", exact: true });
export const dockAdd = (page: Page) => page.getByRole("button", { name: "添加内容", exact: true });
export const dockResize = (page: Page) => page.getByRole("separator", { name: "调整右侧面板宽度" });
export const boardList = (page: Page) => page.locator('[data-slot="background-tasks-board"]');
export const boardChildHeader = (page: Page) => page.locator('[data-slot="board-child-header"]');
export const sessionRow = (page: Page, title: string) => page.getByRole("navigation", { name: "工作区会话列表" }).getByRole("treeitem", { name: title, exact: true });

/** 停靠区标签条上的文字，按显示顺序。 */
export async function dockTabNames(page: Page): Promise<string[]> {
  return dockTabs(page).evaluateAll((tabs) => tabs.map((tab) => tab.textContent?.trim() ?? ""));
}

/** 停靠区收起时点页头开关展开；已展开时什么都不做。 */
export async function openDock(page: Page) {
  if (await dockPanel(page).isVisible()) return;
  await dockToggle(page).click();
  await expect(dockPanel(page)).toBeVisible();
}

/** 添加一种内容（「浏览器」「文件」「后台任务」）：选择页在就点选择页，否则经 `+` 菜单。 */
export async function addDockContent(page: Page, label: "浏览器" | "文件" | "后台任务") {
  await openDock(page);
  if (await dockPicker(page).isVisible()) {
    await dockPicker(page).getByRole("button", { name: label }).click();
    return;
  }
  await dockAdd(page).click();
  await page.getByRole("menuitem", { name: label }).click();
}

/** 打开（或激活）「文件」标签。 */
export async function openDockFiles(page: Page) {
  await openDock(page);
  if (await dockTab(page, "文件").isVisible()) await dockTab(page, "文件").click();
  else await addDockContent(page, "文件");
  await expect(dockTab(page, "文件")).toHaveAttribute("aria-selected", "true");
}

/** 打开（或激活）「后台任务」标签。 */
export async function openDockBoard(page: Page) {
  await openDock(page);
  if (await dockTab(page, "后台任务").isVisible()) await dockTab(page, "后台任务").click();
  else await addDockContent(page, "后台任务");
  await expect(dockTab(page, "后台任务")).toHaveAttribute("aria-selected", "true");
}

/** 看板里进入某个子 Agent 的详情（先确保停在列表）。 */
export async function openBoardChild(page: Page, label: string) {
  await openDockBoard(page);
  const back = page.getByRole("button", { name: "返回后台任务" });
  if (await back.isVisible()) await back.click();
  await boardList(page).locator('[data-background-task][data-kind="session"]').filter({ hasText: label }).getByRole("button", { name: label }).click();
  await expect(boardChildHeader(page)).toContainText(label);
}

/** 停靠区 store 此刻的事实（开发模式下按源码路径 import 同一个模块实例）。 */
export async function dockStoreState(page: Page): Promise<{ open: boolean; maximized: boolean; bySession: Record<string, { order: string[]; active: string | null }> }> {
  return page.evaluate(async () => {
    const modulePath = "/lib/dock/dock-store.ts";
    const { useDockStore } = await import(/* @vite-ignore */ modulePath);
    const { open, maximized, bySession } = useDockStore.getState();
    return JSON.parse(JSON.stringify({ open, maximized, bySession }));
  });
}

/* ---------- 不重挂与滚动探针 ---------- */

/** 在节点上打标记：之后同一个节点还在（`[data-mount-probe=name]` 计数为 1）即没有被卸载重挂。 */
export async function markMounted(locator: Locator, name: string) {
  await locator.evaluate((element, probe) => element.setAttribute("data-mount-probe", probe), name);
}

export const mountProbe = (page: Page, name: string) => page.locator(`[data-mount-probe="${name}"]`);

/**
 * 找到 `root` 自身或其后代里第一个真正在纵向滚动的元素并打标记，返回指向它的定位器。须在 `root` 可见时调用
 * （隐藏元素读不到尺寸）。
 */
export async function scrollerIn(page: Page, root: Locator, name: string): Promise<Locator> {
  const found = await root.evaluate((element, probe) => {
    const candidates = [element, ...element.querySelectorAll<HTMLElement>("*")];
    const scroller = candidates.find((node) => {
      const style = getComputedStyle(node);
      return /(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 1;
    });
    scroller?.setAttribute("data-scroll-probe", probe);
    return scroller !== undefined;
  }, name);
  expect(found, `${name} 里没有可滚动的元素`).toBe(true);
  return page.locator(`[data-scroll-probe="${name}"]`);
}

export async function scrollTo(scroller: Locator, top: number) {
  await scroller.evaluate((element, value) => {
    element.scrollTop = value;
  }, top);
}

export const scrollTopOf = (scroller: Locator) => scroller.evaluate((element) => Math.round(element.scrollTop));
