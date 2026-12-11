import type React from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));
// 服务端渲染读 zustand 的初始状态；会话状态推送的镜像换成可控的表。
const sessionStatuses = vi.hoisted(() => new Map<number, string | null>());
const awaitingCalls = vi.hoisted(() => new Map<number, number>());
vi.mock("@/lib/session-status/session-status-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/session-status/session-status-store")>(),
  useSessionExecutionStatus: (sessionId: number | null | undefined) => (sessionId == null ? null : sessionStatuses.get(sessionId) ?? null),
  useSessionStatus: (sessionId: number | null | undefined) => (sessionId == null || !sessionStatuses.has(sessionId) ? null : {
    executionStatus: sessionStatuses.get(sessionId) ?? null, awaitingDecisions: awaitingCalls.get(sessionId) ?? 0, unread: false,
  }),
}));

// 开合与前台等待同样读 store：换成可控的表（终端卡片在展开体里，去留操作看前台等待）。
const surface = vi.hoisted(() => ({ open: new Set<string>(), waits: new Map<number, string[]>(), board: new Map<number, unknown[]>() }));
vi.mock("@/lib/assistant/turn/disclosure-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/assistant/turn/disclosure-store")>(),
  useDisclosure: (_sessionId: number, key: string, defaultOpen: boolean) => [surface.open.has(key) || defaultOpen, () => undefined],
}));
vi.mock("@/lib/background-tasks/background-tasks-store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/background-tasks/background-tasks-store")>(),
  useForegroundWaits: (sessionId: number | null) => (sessionId === null ? [] : surface.waits.get(sessionId) ?? []),
  // 看板条目：在看板上的调用归侧栏。
  useBackgroundTasksStore: (selector: (state: { sessions: Record<number, unknown[]> }) => unknown) => selector({ sessions: Object.fromEntries(surface.board) }),
}));

const onBoard = (sessionId: number, entry: Record<string, unknown>) => surface.board.set(sessionId, [entry]);
const commandEntry = (toolCallId: string) => ({ kind: "command", toolCallId, label: "make", status: "running", startedAt: "2026-01-01", endedAt: null, sessionId: null });
const childEntry = (toolCallId: string, sessionId: number) => ({ kind: "session", toolCallId, label: "审查代码", status: null, startedAt: null, endedAt: null, sessionId });

import { CallRow } from "@/components/conversation/tools/call-row";
import { DockActionsProvider } from "@/lib/dock/dock-actions-context";
import { callKey, useDisclosureStore } from "@/lib/assistant/turn/disclosure-store";
import { createQueryClient } from "@/lib/query/query-client";
import type { ToolArtifact } from "@/lib/assistant/tools/tool-artifact";

function artifact(overrides: Partial<ToolArtifact> = {}): ToolArtifact {
  return {
    backendStatus: "completed",
    awaitingUser: false,
    background: false,
    displayData: null,
    cancelReason: null,
    ...overrides,
  };
}

type RenderProps = { interactive?: boolean; readonly?: boolean; inherited?: boolean; sessionCancelling?: boolean; toolName?: string; args?: Record<string, unknown> };

function render(overrides: Partial<ToolArtifact> = {}, { toolName = "read_file", args = {}, ...props }: RenderProps = {}): string {
  // 终端命令的展开体经 `useOpenLink` 接上链接打开，需要 Query 上下文（应用里由根组件提供）。
  return renderToStaticMarkup(
    <QueryClientProvider client={createQueryClient()}>
      <CallRow sessionId={7} toolCallId="call-1" toolName={toolName} args={args} artifact={artifact(overrides)} {...props} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  useDisclosureStore.setState({ sessions: {} });
  surface.open.clear();
  surface.waits.clear();
  surface.board.clear();
  sessionStatuses.clear();
  awaitingCalls.clear();
});

/** 展开 `call-1` 的详情（终端卡片在展开体里）。 */
function openCall(): void {
  surface.open.add(callKey("call-1"));
}

describe("CallRow 标题与目标", () => {
  it("标题、目标与图标按工具目录从参数算出", () => {
    const read = render({}, { args: { path: "src/a.ts" } });
    expect(read).toContain("读取文件");
    expect(read).toContain("src/a.ts");
    expect(read).toContain("lucide-eye");
  });

  it("命令的标题使用它自己的 intent 参数，不重复命令；没写意图时目标露首行", () => {
    const html = render({}, { toolName: "execute_terminal", args: { intent: "运行后端单元测试", command: "uv run pytest -q\necho done" } });
    expect(html).toContain("运行后端单元测试");
    expect(html).not.toContain("uv run pytest -q");
    const bare = render({}, { toolName: "execute_terminal", args: { command: "uv run pytest -q\necho done" } });
    expect(bare).toContain("uv run pytest -q");
    expect(bare).not.toContain("echo done");
    expect(html).toContain("lucide-terminal");
  });

  it("目录里没有的工具退回工具名与扳手图标", () => {
    const html = render({}, { toolName: "future_tool" });
    expect(html).toContain("future_tool");
    expect(html).toContain("lucide-wrench");
  });

  it("排队时标题扫光，参数到达前后形态不变", () => {
    expect(render({ backendStatus: "pending" })).toMatch(/data-slot="call-title"[^>]*shimmer/);
    expect(render({ backendStatus: "pending" }, { args: { path: "a.ts" } })).toMatch(/data-slot="call-title"[^>]*shimmer/);
  });
});

describe("CallRow 状态位", () => {
  it("运行中标题扫光、状态文字只留给读屏，失败显示告警、取消显示叉；成功不画对勾", () => {
    const running = render({ backendStatus: "running" });
    expect(running).toMatch(/data-slot="call-title"[^>]*shimmer/);
    expect(running).toContain('<span class="sr-only">执行中</span>');
    expect(render({ backendStatus: "failed" })).toContain("lucide-circle-alert");
    expect(render({ backendStatus: "cancelled", cancelReason: "已取消" })).toContain("lucide-circle-x");
    const done = render();
    expect(done).not.toContain("lucide-check");
    expect(done).not.toContain("animate-spin");
    expect(done).not.toContain("shimmer");
    expect(done).not.toContain("已完成");
  });

  it("失败只画红色标志、不写原因且不可展开；取消照写原因、保持中性、不抹去操作记录", () => {
    const failed = render({ backendStatus: "failed", displayData: { kind: "read-file-meta", path: "a.ts" } });
    expect(failed).toContain("lucide-circle-alert");
    expect(failed).toContain("text-destructive");
    expect(failed).not.toContain('data-slot="call-problem"');
    expect(failed).not.toContain("aria-expanded");
    expect(render({ backendStatus: "cancelled", cancelReason: "已取消" })).not.toContain("line-through");
  });

});

describe("CallRow 附加态", () => {
  it("等待用户在元信息里标「等你操作」", () => {
    const html = render({ backendStatus: "pending", awaitingUser: true });
    expect(html).toContain("等你操作");
    expect(html).not.toContain("animate-spin");
    expect(html).toContain("等待你的操作");
  });

  // 目的：审批就地画成卡片、决定后收成一行；潜在缺陷：只读面露出决定按钮，或驳回后看不出结果。
  it("停在审批上的命令就地画成审批卡，驳回后收成一行写「已拒绝」", () => {
    const displayData = { kind: "terminal-approval", command: "rm -v a.png", shell: "zsh", cwd: "/w", intent: "删除临时截图", escalation: "no_sandbox" };
    const card = render({ backendStatus: "pending", awaitingUser: true, displayData }, { toolName: "execute_terminal", interactive: true });
    expect(card).toContain('data-slot="awaiting-card"');
    expect(card).toContain("rm -v a.png");
    expect(card).toContain("完全访问（不进沙箱）");
    expect(card).toContain("允许一次");
    expect(card).not.toContain('data-slot="call-row"');
    expect(render({ backendStatus: "pending", awaitingUser: true, displayData }, { toolName: "execute_terminal", interactive: false })).not.toContain("允许一次");
    const rejected = render({ backendStatus: "completed", displayData: { ...displayData, decision: "reject" } }, { toolName: "execute_terminal" });
    expect(rejected).toContain("已拒绝");
    expect(rejected).not.toContain("允许一次");
  });

  it("后台占位未结束时标题扫光，结束后停止", () => {
    expect(render({ backendStatus: "pending", background: true })).toMatch(/data-slot="call-title"[^>]*shimmer/);
    const done = render({ backendStatus: "completed", background: true });
    expect(done).not.toContain("shimmer");
    expect(done).not.toContain("后台运行中");
  });
});

describe("CallRow kind 视图", () => {
  it("有展开体的 kind 整行是折叠按钮，元信息来自视图", () => {
    const html = render({
      displayData: { kind: "content-search-results", pattern: "tick", match_count: 3, matches: [{ path: "a.ts", line: 1, content: "tick" }] },
    });
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*data-slot="call-row"/);
    expect(html).toContain("3 个命中");
  });

  it.each(["failed", "cancelled"] as const)("%s 保留实际终端输出的展开入口", (backendStatus) => {
    const html = render({ backendStatus, cancelReason: backendStatus === "cancelled" ? "已停止" : null, displayData: {
      kind: "terminal-result", command: "make", output: "partial", end: backendStatus === "failed" ? "timed_out" : "cancelled",
    } }, { toolName: "execute_terminal" });
    expect(html).not.toContain('data-terminal-viewport="true"');
    // 取消写原因，失败只有标志。
    if (backendStatus === "cancelled") expect(html).toContain("已停止");
    else expect(html).not.toContain('data-slot="call-problem"');
    // 被停下的命令没有退出码：不再显示旧的 -1 占位。
    expect(html).not.toContain("exit -1");
  });

  it("未知 kind 不崩溃、没有元信息也不可展开", () => {
    const html = render({ displayData: { kind: "future-kind", payload: "x" } });
    expect(html).toContain("读取文件");
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("payload");
  });

  it("命令退出码非 0 时元信息给 exit N 并保留折叠输出入口", () => {
    const html = render({
      displayData: { kind: "terminal-result", command: "bun run typecheck", output: "error TS2304", exit_code: 2, workdir: "/w" },
    }, { toolName: "execute_terminal", args: { description: "运行类型检查", command: "bun run typecheck" } });
    expect(html).toContain("exit 2");
    expect(html).not.toContain('data-terminal-viewport="true"');
  });

  it("被信号结束的命令显示信号而不是退出码", () => {
    const html = render({ displayData: { kind: "terminal-result", command: "./server", output: "", end: "signaled", signal: 9 } }, { toolName: "execute_terminal" });
    expect(html).toContain("signal 9");
    expect(html).not.toContain("exit ");
  });

  it("命令运行中与结束后都默认折叠（没有用户覆盖时）", () => {
    const running = render({ backendStatus: "running", displayData: { kind: "terminal-result", command: "make", output: "building" } });
    expect(running).not.toContain('data-terminal-viewport="true"');
    const done = render({ displayData: { kind: "terminal-result", command: "make", output: "built", end: "exited", exit_code: 0 } });
    expect(done).not.toContain('data-terminal-viewport="true"');
    expect(done).not.toContain("exit 0");
  });

  // 查看派生会话进度的行：有「打开」、有展开体，子会话在跑时有停止，覆盖后台与只读两种裁剪。
  const sessionRead = (overrides: Partial<ToolArtifact> = {}, props: { interactive?: boolean; readonly?: boolean } = {}) => renderToStaticMarkup(
    <MemoryRouter>
      <CallRow
        sessionId={7}
        toolCallId="call-read"
        toolName="session_read"
        args={{ session_id: 41 }}
        artifact={artifact({ displayData: { kind: "agent-session-result", operation: "read", session_id: 41, agent_name: "前端部分", final_output: "做完了", end_reason: null }, ...overrides })}
        {...props}
      />
    </MemoryRouter>,
  );

  // 目的：对齐 Claude Code，子 Agent 的状态、打开与停止都在看板；时间线的委派行只留一行、点击定位过去。
  it("委派行在看板上：只留一行、点行定位看板，不再说子会话状态，也没有打开与停止", () => {
    sessionStatuses.set(501, "running");
    awaitingCalls.set(501, 1);
    onBoard(7, childEntry("call-1", 501));
    const html = render({ displayData: { kind: "delegation-result", title: "审查代码", child_session_id: 501 } }, { toolName: "delegate_task", args: { agent_name: "审查代码", message: "看看" } });
    expect(html).toContain("在后台任务中查看：");
    expect(html).not.toMatch(/运行中|待你处理|打开子 Agent|停止会话/);
    expect(html).not.toContain("aria-expanded");
  });

  // 目的：分叉带上全部历史（看板也带继承条目）；潜在缺陷：继承来的委派行打不开子 Agent，或显示来源那边此刻的状态。
  it("分叉里继承来的委派行同样在看板上：点行进看板，不显示子会话此刻的状态", () => {
    sessionStatuses.set(501, "running");
    onBoard(7, { ...childEntry("call-1", 501), inherited: true, status: "completed" });
    const html = render({ displayData: { kind: "delegation-result", title: "审查代码", child_session_id: 501 } }, { toolName: "delegate_task", inherited: true, interactive: false });
    expect(html).toContain("在后台任务中查看：");
    expect(html).not.toMatch(/运行中|待你处理/);
  });

  // 目的：没有聚焦会话时不静默无效；潜在缺陷：按钮照常可点却什么都不发生。
  it("看板入口只在有聚焦会话时可点", () => {
    onBoard(7, childEntry("call-1", 501));
    const row = (wrap: (node: React.ReactNode) => React.ReactNode) => renderToStaticMarkup(<QueryClientProvider client={createQueryClient()}>{wrap(
      <CallRow sessionId={7} toolCallId="call-1" toolName="delegate_task" args={{ message: "看看" }} artifact={artifact({ displayData: { kind: "delegation-result", title: "审查代码", child_session_id: 501 } })} />,
    )}</QueryClientProvider>);
    const button = (html: string) => html.match(/<button[^>]*data-slot="call-row"[^>]*>/)?.[0] ?? "";
    expect(button(row((node) => node))).toContain("disabled");
    expect(button(row((node) => <DockActionsProvider sessionId={7}>{node}</DockActionsProvider>))).not.toContain("disabled");
  });

  // 目的：子会话视图里的下级委派没有看板可去；潜在缺陷：孙会话只能等它汇报后才打得开、看不到它在跑。
  it("看板之外（只读阅读器里的下级委派）：展开看委派指令，行上有子会话状态与「打开」", () => {
    sessionStatuses.set(501, "running");
    const html = renderToStaticMarkup(<MemoryRouter><QueryClientProvider client={createQueryClient()}>
      <CallRow sessionId={7} toolCallId="call-1" toolName="delegate_task" args={{ message: "看看" }} interactive={false} artifact={artifact({ displayData: { kind: "delegation-result", title: "审查代码", child_session_id: 501 } })} />
    </QueryClientProvider></MemoryRouter>);
    expect(html).toContain("aria-expanded");
    expect(html).toContain("运行中");
    expect(html).toContain("打开子 Agent：审查代码");
    expect(html).not.toMatch(/停止会话|在后台任务中查看/);
  });

  it("工具自身取消时不再叠子会话状态", () => {
    sessionStatuses.set(41, "cancelled");
    const html = sessionRead({ backendStatus: "cancelled", cancelReason: "已取消" });
    expect(html).toContain("已取消");
    expect(html).not.toContain("已停止");
  });

  it("只读阅读器里当前 Session 没有看板：仍可打开与展开，打开悬停才显示", () => {
    onBoard(7, commandEntry("call-read"));
    const html = sessionRead({}, { interactive: false, readonly: true });
    expect(html).toContain("打开会话：前端部分");
    expect(html.match(/<button[^>]*打开会话[^>]*>/)?.[0]).toContain("data-reveal");
    expect(html).toContain("aria-expanded");
    expect(html).not.toContain("在后台任务中查看");
  });

  it("后台命令在看板上：只留一行、点行定位看板，输出与停止都在看板", () => {
    onBoard(7, commandEntry("call-1"));
    const html = render({ backendStatus: "pending", background: true, displayData: { kind: "terminal-result", command: "make", output: "x" } }, { toolName: "execute_terminal" });
    expect(html).toContain("在后台任务中查看：");
    expect(html).toMatch(/<button[^>]*data-slot="call-row"/);
    expect(html).not.toContain("停止终端命令");
    expect(html).not.toContain("aria-expanded");
  });

  it("不在看板上的后台记录（早已滑出看板的旧命令）就地展开，不指向找不到它的看板", () => {
    const html = render({ backendStatus: "completed", background: true, displayData: { kind: "terminal-result", command: "make", output: "x" } }, { toolName: "execute_terminal" });
    expect(html).not.toContain("在后台任务中查看");
  });

  it("消息卡片可以打开收件方，但不授予停止对方的能力", () => {
    sessionStatuses.set(41, "running");
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <CallRow sessionId={9} toolCallId="call-send" toolName="session_send"
          args={{ session_id: 41, message: "进展" }}
          artifact={artifact({ displayData: {
            kind: "agent-session-result", operation: "send", session_id: 41, agent_name: "前端部分",
          } })}
        />
      </MemoryRouter>,
    );
    expect(html).toContain("打开会话：前端部分");
    expect(html).not.toContain("停止会话");
  });

  it("进度读取行不再有停止：停止只在看板", () => {
    sessionStatuses.set(41, "running");
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <CallRow sessionId={9} toolCallId="call-read" toolName="session_read"
          args={{ session_id: 41 }}
          artifact={artifact({ displayData: { kind: "agent-session-result", operation: "read", session_id: 41, agent_name: "前端部分" } })}
        />
      </MemoryRouter>,
    );
    expect(html).toContain("打开会话：前端部分");
    expect(html).not.toContain("停止会话");
  });

  it("只读面不渲染停止与转到后台", () => {
    const html = render({ backendStatus: "running", displayData: { kind: "terminal-result", command: "make", output: "" } }, { interactive: false });
    expect(html).not.toContain("停止终端命令");
    expect(html).not.toContain("转到后台");
  });
});

describe("CallRow 运行时长", () => {
  const startedSecondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();

  it("运行超过 3 秒才在标题后显示时长，所有工具一样", () => {
    expect(render({ backendStatus: "running", startedAt: startedSecondsAgo(1) })).not.toContain('data-slot="call-elapsed"');
    const html = render({ backendStatus: "running", startedAt: startedSecondsAgo(75) }, { toolName: "mcp__jira__search", args: { query: "bug" } });
    expect(html).toMatch(/data-slot="call-elapsed"[^>]*>1分钟1[45]秒</);
    expect(html.indexOf('data-slot="call-title"')).toBeLessThan(html.indexOf('data-slot="call-elapsed"'));
  });

  it("没有运行起点（结束、后台、冷重建）不显示时长", () => {
    expect(render({ backendStatus: "completed" })).not.toContain('data-slot="call-elapsed"');
  });
});

describe("终端卡片", () => {
  const running = { backendStatus: "running" as const, displayData: { kind: "terminal-result", command: "git pull origin main", workdir: "/w" } };

  it("行上没有停止与转到后台：去留操作在卡片底部状态条", () => {
    surface.waits.set(7, ["call-1"]);
    const collapsed = render(running, { toolName: "execute_terminal" });
    expect(collapsed).not.toContain("停止终端命令");
    expect(collapsed).not.toContain("转到后台");

    openCall();
    const html = render(running, { toolName: "execute_terminal" });
    const bar = html.slice(html.indexOf('data-slot="terminal-status-bar"'));
    expect(html.indexOf("data-terminal-command")).toBeLessThan(html.indexOf('data-slot="terminal-status-bar"'));
    expect(bar).toContain("运行中");
    expect(bar).toContain("转到后台");
    expect(bar).toContain("停止终端命令");
  });

  it("去留操作与时长同一门槛：刚启动不出现，跑满 3 秒或没有运行起点（冷重建）才出现", () => {
    surface.waits.set(7, ["call-1"]);
    openCall();
    const startedAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const fresh = render({ ...running, startedAt: startedAgo(1) }, { toolName: "execute_terminal" });
    expect(fresh).toContain("运行中");
    expect(fresh).not.toContain("转到后台");
    expect(fresh).not.toContain("停止终端命令");
    const ranAWhile = render({ ...running, startedAt: startedAgo(5) }, { toolName: "execute_terminal" });
    expect(ranAWhile).toContain("转到后台");
    expect(ranAWhile).toContain("停止终端命令");
    expect(render(running, { toolName: "execute_terminal" })).toContain("停止终端命令");
  });

  it("还没有输出时命令已可见，不画输出占位、由状态条说运行中", () => {
    openCall();
    const html = render(running, { toolName: "execute_terminal" });
    expect(html).toMatch(/data-terminal-command="true"[^>]*>git pull origin main</);
    expect(html).not.toContain("等待输出");
    expect(html).not.toContain("无输出");
    expect(html).toContain("运行中");
  });

  it("不在前台等待表里时只有停止；结束后状态条换成结局、操作消失", () => {
    openCall();
    const live = render(running, { toolName: "execute_terminal" });
    expect(live).not.toContain("转到后台");
    expect(live).toContain("停止终端命令");
    const done = render({ displayData: { ...running.displayData, output: "Already up to date.\n", end: "exited", exit_code: 0 } }, { toolName: "execute_terminal" });
    expect(done).not.toContain("停止终端命令");
    expect(done).toContain("已结束");
  });

  it("Session 停止中收起操作，状态条说正在停止", () => {
    openCall();
    const html = render(running, { toolName: "execute_terminal", sessionCancelling: true });
    expect(html).not.toContain("停止终端命令");
    expect(html).toContain("正在停止…");
  });
});

describe("CallRow 等你操作：就地画成卡片", () => {
  const question = { kind: "user-question", questions: [{ question: "用哪种存储？", header: "存储", options: [{ label: "Cookie", description: "后端下发" }, { label: "本地", description: "实现最快" }], multi_select: false }] };
  const awaiting = (displayData: Record<string, unknown>): Partial<ToolArtifact> => ({ backendStatus: "pending", awaitingUser: true, displayData });

  it("提问：卡片取代调用行；是对话流里唯一用信息蓝边框的容器", () => {
    const html = render(awaiting(question), { toolName: "ask_user", args: { questions: question.questions } });
    expect(html).toContain('data-slot="awaiting-card"');
    expect(html).toContain("border-[color-mix(in_oklab,var(--info)_38%,transparent)]");
    expect(html).toContain('data-slot="question-card"');
    expect(html).toContain("用哪种存储？");
    expect(html).not.toContain('data-slot="call-row"');
  });

  it("决定之后变回一行；没有等待卡片的 kind 等待时仍是一行、标「等你操作」", () => {
    const settled = render({ displayData: { ...question, decision: "approve", answers: { "用哪种存储？": "Cookie" } } }, { toolName: "ask_user" });
    expect(settled).toContain('data-slot="call-row"');
    expect(settled).toContain("已作答");
    const generic = render(awaiting({ kind: "future-decision" }), { toolName: "future_tool" });
    expect(generic).toContain('data-slot="call-row"');
    expect(generic).toContain("等你操作");
  });
});
