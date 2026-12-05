import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionRemoval } from "@/lib/removal/removal-registry";

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));
// 服务端渲染读 store 的初始状态；组件只经 useBackgroundTasks / useForegroundWaits 读，这里换成可控的表。
const board = vi.hoisted(() => ({ entries: new Map<number, unknown[]>(), waits: new Map<number, string[]>(), parts: new Map<string, unknown>(), open: new Set<string>(), statuses: {} as Record<number, { executionStatus: string | null }> }));
// 子 Agent 的状态读会话状态推送：同样换成可控的表。
vi.mock("@/lib/session-status/session-status-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/session-status/session-status-store")>(),
  useSessionStatusStore: (selector: (state: { sessions: Record<number, { executionStatus: string | null }> }) => unknown) => selector({ sessions: board.statuses }),
}));
vi.mock("@/lib/background-tasks/background-tasks-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/background-tasks/background-tasks-store")>(),
  useBackgroundTasks: (sessionId: number | null) => (sessionId === null ? [] : board.entries.get(sessionId) ?? []),
  useForegroundWaits: (sessionId: number | null) => (sessionId === null ? [] : board.waits.get(sessionId) ?? []),
  useBackgroundTaskPart: (_sessionId: number, toolCallId: string) => board.parts.get(toolCallId) ?? null,
}));

// 服务端渲染时 zustand 只读初始状态：看板视图直接读 store 的当前值。
vi.mock("@/lib/background-tasks/board-view-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/background-tasks/board-view-store")>();
  return { ...actual, useBoardView: (sessionId: number) => actual.useBoardViewStore.getState().bySession[sessionId] ?? { focus: null, reveal: null } };
});

vi.mock("@/lib/assistant/turn/disclosure-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/assistant/turn/disclosure-store")>(),
  useDisclosure: (_sessionId: number, key: string, defaultOpen: boolean) => [board.open.has(key) || defaultOpen, () => undefined],
}));

import { ForegroundWaitAction } from "@/components/conversation/tools/foreground-wait-action";
import { readToolArtifact } from "@/lib/assistant/tools/tool-artifact";
import { BackgroundTasksActions, BackgroundTasksBody, BackgroundTasksSummary, useBackgroundTasksHasContent } from "@/components/conversation-aside/background-tasks-card";
import type { BackgroundCommandEntry, TransportBackground, TransportBackgroundWork, TransportToolCallPart } from "@/lib/assistant/contract";
import { toToolCallPart } from "@/lib/assistant/transport-message-converter";
import { parseTransportState, TransportSnapshotValidationError } from "@/lib/assistant/transport/snapshot-validation";
import { backgroundToolCall } from "@/lib/assistant/session-commands";
import { callKey, useDisclosureStore } from "@/lib/assistant/turn/disclosure-store";
import { useBackgroundTasksStore } from "@/lib/background-tasks/background-tasks-store";
import { sessionBoardStatus } from "@/lib/background-tasks/board-items";
import { BackgroundTasksBoard } from "@/components/background-tasks/background-tasks-board";
import { useBoardViewStore } from "@/lib/background-tasks/board-view-store";
import { createQueryClient } from "@/lib/query/query-client";

import { transportState, indexedState } from "./transport-fixtures";

const WORK = { label: "make watch", startedAt: "2026-10-28T08:00:00+00:00", endedAt: null } satisfies TransportBackgroundWork;

function entry(toolCallId: string, overrides: Partial<BackgroundCommandEntry> = {}): BackgroundCommandEntry {
  return {
    kind: "command", turn: 1, inherited: false,
    sessionId: null, outstanding: null, subtasks: null,
    toolCallId,
    label: `terminal_command:${toolCallId}`,
    status: "running",
    startedAt: "2026-10-28T08:00:00+00:00",
    endedAt: null,
    ...overrides,
  };
}

function terminalPart(toolCallId: string, overrides: Partial<TransportToolCallPart> = {}): TransportToolCallPart {
  return {presentation: "activity",
    type: "tool-call",
    toolCallId,
    toolName: "execute_terminal",
    args: { command: "make watch" },
    status: "pending",
    awaitingUser: false,
    displayData: { kind: "terminal-result", command: "make watch", workdir: "/work" },
    background: WORK,
    ...overrides,
  };
}

function withParts(parts: TransportToolCallPart[], background: Partial<TransportBackground> = {}) {
  return transportState({ messages: [{ id: "m1", role: "assistant", turn: 1, inherited: false, clientMessageId: null, source: null, outcome: null, parts }] as never, background });
}

beforeEach(() => {
  useBackgroundTasksStore.setState({ sessions: {}, foregroundWaits: {}, parts: {} });
  useDisclosureStore.setState({ sessions: {} });
  board.entries.clear();
  board.waits.clear();
  board.parts.clear();
  board.open.clear();
});
afterEach(() => vi.unstubAllGlobals());

describe("snapshot background.tasks 与工具 part background", () => {
  it("background.tasks 是必填数组，条目按固定字段校验", () => {
    const withoutEntries = transportState();
    delete (withoutEntries.background as Partial<TransportBackground>).tasks;
    expect(() => parseTransportState(withoutEntries)).toThrow(TransportSnapshotValidationError);

    const snapshot = transportState({
      background: { tasks: [entry("a"), entry("b", { status: "completed", endedAt: "2026-10-28T08:01:00+00:00" })] },
    });
    expect(parseTransportState(snapshot)).toBe(snapshot);
    expect(() => parseTransportState(transportState({ background: { tasks: [entry("a"), entry("a")] } })))
      .toThrow(/background\.tasks\[1\]\.toolCallId/);
    expect(() => parseTransportState(transportState({ background: { tasks: [{ ...entry("a"), mode: "background" } as never] } })))
      .toThrow(/background\.tasks\[0\]/);
  });

  // 目的：part 的 background 是后端 BackgroundWork 的固定形状；潜在缺陷：沿用旧的 true 或缺字段时卡片仍显示「后台」、看板却没有记录可读。
  it("工具 part 的 background 是固定字段的工作记录", () => {
    const withPart = (background: unknown) => transportState({
      messages: [{ id: "a1", role: "assistant", turn: 1, inherited: false, clientMessageId: null, source: null, outcome: null, parts: [{ ...terminalPart("c1"), background } as never] }],
    });
    const ok = withPart(WORK);
    expect(parseTransportState(ok)).toBe(ok);
    expect(() => parseTransportState(withPart(true))).toThrow(/background/);
    expect(() => parseTransportState(withPart({ ...WORK, endedAt: undefined }))).toThrow(/background/);
    // 字段集合精确：多出的字段（如已删除的 kind）同样拒收。
    expect(() => parseTransportState(withPart({ ...WORK, kind: "terminal_command" }))).toThrow(/background/);
  });

  it("background.foregroundWaits 是必填的唯一 id 数组", () => {
    const withoutWaits = transportState();
    delete (withoutWaits.background as Partial<TransportBackground>).foregroundWaits;
    expect(() => parseTransportState(withoutWaits)).toThrow(TransportSnapshotValidationError);
    const snapshot = transportState({ background: { foregroundWaits: ["c1"] } });
    expect(parseTransportState(snapshot)).toBe(snapshot);
    expect(() => parseTransportState(transportState({ background: { foregroundWaits: ["c1", "c1"] } })))
      .toThrow(/background\.foregroundWaits\[1\]/);
  });

  it("converter 把 part 的 background 交给卡片，作为所有工具共用的「在后台」事实", () => {
    const placeholder = toToolCallPart(terminalPart("c1"));
    expect(readToolArtifact((placeholder as { artifact?: unknown }).artifact).background).toBe(true);
    const foreground = toToolCallPart(terminalPart("c2", { background: undefined, status: "running" }));
    expect(readToolArtifact((foreground as { artifact?: unknown }).artifact).background).toBe(false);
  });

  it("converter 用后端短提示说明后台占位的取消原因", () => {
    const interrupted = toToolCallPart({presentation: "activity",  type: "tool-call", toolCallId: "c2", toolName: "execute_terminal", args: {}, status: "cancelled", cancelReason: "已中断", background: { ...WORK, endedAt: "2026-10-28T08:05:00+00:00" }, awaitingUser: false });
    expect(readToolArtifact((interrupted as { artifact?: unknown }).artifact).cancelReason).toBe("已中断");
  });
});

describe("ForegroundWaitAction", () => {
  it("只在 background.foregroundWaits 列出该调用时提供「转到后台」", () => {
    expect(renderToStaticMarkup(<ForegroundWaitAction sessionId={1} toolCallId="c1" />)).toBe("");
    board.waits.set(1, ["c1"]);
    expect(renderToStaticMarkup(<ForegroundWaitAction sessionId={1} toolCallId="c1" />)).toContain("转到后台");
  });
});

describe("后台任务卡", () => {
  it("这个 Session 有过后台工作才算有内容；运行中在前、已结束收成「N 已结束」", () => {
    const HasContent = ({ sessionId }: { sessionId: number }) => <>{String(useBackgroundTasksHasContent(sessionId))}</>;
    expect(renderToStaticMarkup(<HasContent sessionId={1} />)).toBe("false");
    board.entries.set(1, [
      entry("run", { label: "cd /work && make" }),
      entry("done", { status: "completed", endedAt: "2026-10-28T08:00:42+00:00" }),
    ]);
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toBe("1 个运行中");
    const html = renderToStaticMarkup(<BackgroundTasksBody sessionId={1} />);
    expect(html).toContain("cd /work &amp;&amp; make");
    expect(html).toContain("1 已结束");
    expect(html).not.toContain("terminal_command:done");
    board.entries.set(1, [entry("done", { status: "completed", endedAt: "2026-10-28T08:00:42+00:00" })]);
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toBe("1 已结束");
    // 全部结束后仍算有内容：一个 Session 里侧栏只出现一次，不随条目结束来回闪。
    expect(renderToStaticMarkup(<HasContent sessionId={1} />)).toBe("true");
  });

  // 目的：工作结束、占位还没落定时条目留在进行中；潜在缺陷：被算进「已结束」或继续计时、露出停止按钮。
  it("收尾中的条目留在进行中：不计时、不能停止，摘要报「收尾中」", () => {
    board.entries.set(1, [entry("a", { status: "settling" })]);
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toBe("收尾中");
    const html = renderToStaticMarkup(<BackgroundTasksBody sessionId={1} />);
    expect(html).toContain("收尾中");
    expect(html).not.toContain("已结束");
    expect(html).not.toContain("停止");
    expect(html).not.toMatch(/\d+s</);
  });

  // 目的：用户停止 Session 不动后台工作，「全部停止」是一次停掉它们的入口；潜在缺陷：没有运行中的条目时仍露出按钮。
  it("标题行的「全部停止」只在有运行中的条目时出现", () => {
    board.entries.set(1, [entry("a", { status: "settling" }), entry("b", { status: "completed" })]);
    expect(renderToStaticMarkup(<BackgroundTasksActions sessionId={1} />)).toBe("");
    board.entries.set(1, [entry("a"), entry("b", { status: "settling" })]);
    expect(renderToStaticMarkup(<BackgroundTasksActions sessionId={1} />)).toContain("全部停止");
  });

  // 目的：对齐 Claude Code，侧栏按「此刻在跑、能停的叶子」平铺；潜在缺陷：已答完、底下还在跑的子 Agent 被当成已结束，
  // 或它自己占一行却不能停。
  it("侧栏平铺叶子：子 Agent 答完了，它底下在跑的命令与会话各占一行、带所属会话、能停；它自己不占行", () => {
    board.statuses = { 9: { executionStatus: "completed" }, 10: { executionStatus: "running" } };
    board.entries.set(1, [entry("own"), {
      kind: "session", turn: 1, inherited: false, toolCallId: "call-child", label: "侧线审查员", status: null, startedAt: null, endedAt: null, sessionId: 9,
      outstanding: true,
      subtasks: [
        { kind: "session", toolCallId: null, sessionId: 10, label: "孙审查员", startedAt: null },
        { kind: "command", toolCallId: "g1", sessionId: 10, label: "npm test", startedAt: "2026-10-28T08:00:00+00:00" },
      ],
    }]);
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toBe("3 个运行中");
    const html = renderToStaticMarkup(<BackgroundTasksBody sessionId={1} />);
    expect(html).not.toContain("侧线审查员");
    expect(html).toContain('data-session-id="10"');
    // 孙会话的命令：名字后带所属会话，停止按所属会话的调用发。
    const row = html.slice(html.indexOf('data-background-task="g1"'));
    expect(row).toContain("npm test");
    expect(row).toContain("孙审查员");
    expect(row).toContain("停止");
    expect(html).not.toContain("已结束");
    board.statuses = {};
  });

  // 目的：对齐 Claude Code，子 Agent 与命令同列；潜在缺陷：子 Agent 的状态被当成快照里的命令状态，或推送还没到时消失。
  it("子 Agent 的看板状态取自会话状态推送：运行或挂起、还没 Run 都算运行中", () => {
    expect(["running", "suspended", null, undefined].map(sessionBoardStatus)).toEqual(["running", "running", "running", "running"]);
    expect(["completed", "failed", "cancelled"].map(sessionBoardStatus)).toEqual(["completed", "failed", "cancelled"]);
  });

  it("看板列出子 Agent：运行中带停止、计入运行数；失败的收进已结束并点出失败数", () => {
    const child = { kind: "session" as const, turn: 1, inherited: false, toolCallId: "call-child", label: "侧线审查员", status: null, startedAt: null, endedAt: null, sessionId: 9, outstanding: false, subtasks: [] };
    board.statuses = {};
    board.entries.set(1, [child]);
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toBe("1 个运行中");
    const html = renderToStaticMarkup(<BackgroundTasksBody sessionId={1} />);
    expect(html).toContain('data-kind="session"');
    expect(html).toContain('data-session-id="9"');
    expect(html).toContain("侧线审查员");
    expect(renderToStaticMarkup(<BackgroundTasksActions sessionId={1} />)).toContain("全部停止");

    board.statuses = { 9: { executionStatus: "failed" } };
    board.entries.set(1, [child, entry("a", { status: "completed" })]);
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toContain("2 已结束");
    expect(renderToStaticMarkup(<BackgroundTasksSummary sessionId={1} />)).toContain("1 失败");
    expect(renderToStaticMarkup(<BackgroundTasksActions sessionId={1} />)).toBe("");
    board.statuses = {};
  });

  it("离开 Session 置空、删除 Session 丢弃桶", () => {
    const store = useBackgroundTasksStore.getState();
    store.sync(1, indexedState(withParts([terminalPart("a")], { tasks: [entry("a")], foregroundWaits: ["c1"] })));
    store.sync(1, null);
    expect(useBackgroundTasksStore.getState().sessions[1]).toBeNull();
    expect(useBackgroundTasksStore.getState().foregroundWaits[1]).toBeNull();
    expect(useBackgroundTasksStore.getState().parts[1]).toBeNull();
    sessionRemoval.removed([1]);
    expect(1 in useBackgroundTasksStore.getState().sessions).toBe(false);
    expect(1 in useBackgroundTasksStore.getState().foregroundWaits).toBe(false);
    expect(1 in useBackgroundTasksStore.getState().parts).toBe(false);
  });

  it("按条目 id 镜像同一个 snapshot 工具 part，part 未变时表的引用不变", () => {
    const store = useBackgroundTasksStore.getState();
    const part = terminalPart("a");
    const first = withParts([part, terminalPart("other")], { tasks: [entry("a")] });
    store.sync(1, indexedState(first));
    const parts = useBackgroundTasksStore.getState().parts[1];
    expect(parts).toEqual({ a: part });
    expect(parts?.a).toBe(part);

    // 无关帧（新消息数组、同一 part 引用）不换表，订阅方不重渲染。
    store.sync(1, indexedState({ ...first, messages: [...first.messages] }));
    expect(useBackgroundTasksStore.getState().parts[1]).toBe(parts);

    // part 变了（如输出追加）就换成新的 part。
    const updated = { ...part, status: "completed" as const };
    store.sync(1, indexedState(withParts([updated], { tasks: [entry("a")] })));
    expect(useBackgroundTasksStore.getState().parts[1]?.a).toBe(updated);

    // 那一轮已不在对话里：条目还在，part 缺失。
    store.sync(1, indexedState(withParts([], { tasks: [entry("a")] })));
    expect(useBackgroundTasksStore.getState().parts[1]).toEqual({});
  });

  // 目的：详情只在看板里；潜在缺陷：侧栏卡又长出一份展开详情，两个阅读面各说各的。
  it("侧栏卡只做摘要：行不展开、没有详情，已结束只是一行入口", () => {
    board.entries.set(1, [entry("a", { label: "terminal_command:make watch" }), entry("b", { status: "completed" })]);
    board.parts.set("a", terminalPart("a"));
    board.open.add(callKey("a"));
    const html = renderToStaticMarkup(<BackgroundTasksBody sessionId={1} />);
    expect(html).toContain("terminal_command:make watch");
    expect(html).not.toContain('aria-expanded="');
    expect(html).not.toContain('data-slot="terminal-status-bar"');
    expect(html).not.toContain("terminal_command:b");
    expect(html).toContain("1 已结束");
  });
});

function renderBoard(sessionId = 1) {
  // 终端命令的展开体经 `useOpenLink` 接上链接打开，需要 Query 上下文。
  return renderToStaticMarkup(
    <QueryClientProvider client={createQueryClient()}><BackgroundTasksBoard sessionId={sessionId} workspaceId={7} /></QueryClientProvider>,
  );
}

describe("「后台任务」看板", () => {
  beforeEach(() => useBoardViewStore.setState({ bySession: {} }));

  it("分「运行中」「已结束」两段，已结束的逐行列出；子 Agent 行可进入", () => {
    board.statuses = { 10: { executionStatus: "failed" } };
    board.entries.set(1, [
      entry("a"),
      { kind: "session", turn: 1, inherited: false, toolCallId: "call-child", label: "侧线审查员", status: null, startedAt: null, endedAt: null, sessionId: 9, outstanding: false, subtasks: [] },
      entry("done", { status: "completed", endedAt: "2026-10-28T08:00:42+00:00" }),
      { kind: "session", turn: 1, inherited: false, toolCallId: "call-broken", label: "失败的子 Agent", status: null, startedAt: null, endedAt: null, sessionId: 10, outstanding: false, subtasks: [] },
    ]);
    const html = renderBoard();
    expect(html).toContain("运行中 2");
    expect(html).toContain("已结束 2");
    expect(html).toContain("· 1 失败");
    expect(html).toContain("terminal_command:done");
    expect(html).toContain('data-session-id="9"');
    board.statuses = {};
  });

  it("运行中的命令也默认收起；展开直接是调用详情，不再套一条调用行，停止只在外壳上", () => {
    board.entries.set(1, [entry("a", { label: "terminal_command:make watch" })]);
    board.parts.set("a", terminalPart("a"));
    expect(renderBoard()).toContain('aria-expanded="false"');
    board.open.add(callKey("a"));
    const html = renderBoard();
    expect(html).toContain('aria-expanded="true"');
    expect(html).not.toContain('data-tool-call-id="a"');
    expect(html).toContain('data-slot="terminal-status-bar"');
    expect(html).not.toContain("停止终端命令");
    expect(html).not.toContain("转到后台");
  });

  it("对应 part 未加载（不在已加载的历史里）时只剩外壳、不可展开", () => {
    board.entries.set(1, [entry("a")]);
    const html = renderBoard();
    const row = html.slice(html.indexOf('data-background-task="a"'));
    expect(row).toContain("terminal_command:a");
    expect(row).not.toContain('aria-expanded="');
    expect(html).not.toContain("data-tool-call-id");
  });

  // 目的：对齐 Claude Code 的「N tasks, M running」；潜在缺陷：子 Agent 答完、底下还在跑时被列进已结束，或子项看不到、停不了。
  it("子 Agent 底下还在跑：它留在运行中、自己不给停止，子项嵌在它下面、各自能停", () => {
    board.statuses = { 9: { executionStatus: "completed" } };
    board.entries.set(1, [{
      kind: "session", turn: 1, inherited: false, toolCallId: "call-child", label: "侧线审查员", status: null, startedAt: null, endedAt: null, sessionId: 9,
      outstanding: true,
      subtasks: [{ kind: "command", toolCallId: "g1", sessionId: 9, label: "npm test", startedAt: "2026-10-28T08:00:00+00:00" }],
    }]);
    const html = renderBoard();
    expect(html).toContain("运行中 1");
    expect(html).not.toContain("已结束");
    const child = html.slice(html.indexOf('data-background-task="call-child"'), html.indexOf('data-slot="board-subtasks"'));
    expect(child).not.toContain("停止子 Agent");
    const group = html.slice(html.indexOf('data-slot="board-subtasks"'));
    expect(group).toContain("1 项运行中");
    expect(group).toContain("npm test");
    expect(group).toContain("停止");
    board.statuses = {};
  });

  // 目的：「没了结」只有后端一个口径；潜在缺陷：下级的汇报刚投进子会话、它还没开出 Run 时，子 Agent 被列进已结束，
  // 父会话却还在等它。
  it("子 Agent 自己已完成、名下也没有在跑的子项，只要后端说它没了结就仍在运行中", () => {
    board.statuses = { 9: { executionStatus: "completed" } };
    board.entries.set(1, [{
      kind: "session", turn: 1, inherited: false, toolCallId: "call-child", label: "侧线审查员", status: null, startedAt: null, endedAt: null, sessionId: 9,
      outstanding: true, subtasks: [],
    }]);
    const html = renderBoard();
    expect(html).toContain("运行中 1");
    expect(html).not.toContain("已结束");
    board.statuses = {};
  });

  // 目的：看板视图按所属会话保留（D8）；潜在缺陷：换到别的会话时停在上一个会话的子会话详情，或换回来时丢了详情。
  // 进详情时列表只隐藏、不卸载，返回时滚动与开合都在。
  it("子会话详情按所属会话保留：别的会话显示自己的列表，换回来仍在详情、列表隐藏着", () => {
    board.entries.set(1, [entry("a")]);
    board.entries.set(2, [entry("b")]);
    useBoardViewStore.getState().setFocus(1, { sessionId: 9, title: "侧线审查员" });
    const other = renderBoard(2);
    expect(other).toContain("terminal_command:b");
    expect(other).not.toContain("侧线审查员");
    const owner = renderBoard(1);
    expect(owner).toContain('data-slot="board-child-header"');
    expect(owner).toContain("侧线审查员");
    // 列表压在详情下面只是看不见（不是 display:none，滚动位置才保得住）。
    expect(owner).toMatch(/<div[^>]*class="[^"]*invisible[^"]*"[^>]*inert=""[^>]*data-slot="background-tasks-board"/);
  });

  it("打开看板：给子会话进子会话详情，给行键回到列表并定位，用完的定位清掉；正看着的子会话被删回到列表", () => {
    const store = useBoardViewStore.getState();
    const view = () => useBoardViewStore.getState().bySession[1];
    store.open(1, { focus: { sessionId: 9, title: "侧线审查员" } });
    expect(view()).toEqual({ focus: { sessionId: 9, title: "侧线审查员" }, reveal: null });

    store.open(1, { revealRowKey: "command:1:a" });
    expect(view()).toEqual({ focus: null, reveal: "command:1:a" });
    store.consumeReveal(1);
    expect(view().reveal).toBeNull();

    store.setFocus(1, { sessionId: 9, title: "侧线审查员" });
    sessionRemoval.removed([9]);
    expect(view().focus).toBeNull();
    sessionRemoval.removed([1]);
    expect(view()).toBeUndefined();
  });
});

describe("backgroundToolCall", () => {
  // http client 按 runtime config 解析后端地址，它读 window；单测跑在 Node 环境，给一个空 window。
  beforeEach(() => vi.stubGlobal("window", {}));
  it("POST 到按 Session 寻址的转后台接口，409 视为不可转", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(backgroundToolCall(3, "call/1")).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringMatching(/\/sessions\/3\/tool-calls\/call%2F1\/background$/),
      expect.objectContaining({ method: "POST" }),
    );
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status: 409 })));
    await expect(backgroundToolCall(3, "c")).resolves.toBeNull();
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(backgroundToolCall(3, "c")).resolves.toEqual(expect.any(String));
  });
});
