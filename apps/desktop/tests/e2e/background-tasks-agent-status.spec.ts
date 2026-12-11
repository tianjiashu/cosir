import { createServer, type ServerResponse } from "node:http";
import { test as base, expect, type Page } from "@playwright/test";
import type { TransportTerminalRunStatus } from "@/lib/assistant/contract";
import { composeMessage } from "../support/compose-reply.mjs";
import { API_ORIGIN as origin } from "./e2e-env";
import { openedSubscriptionCount } from "./frontend-logs";

const terminal = (status: string) => ["completed", "failed", "cancelled"].includes(status);
/** Session 视角 snapshot：一轮回复 + 当前活动；终态时结局写在回复上。 */
function snapshot(turn: number | null, status = "completed", text = "阅读内容") {
  if (turn === null) return { title: "子 Agent", messages: [], messageOffset: 0, activity: null, queuedMessages: [], contextUsage: null, outputs: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] } };
  const ended = terminal(status);
  return {
    title: "子 Agent",
    messages: [composeMessage({
      id: `assistant-turn-${turn}`, role: "assistant", turn, inherited: false, origin: null, clientMessageId: null,
      parts: [{ type: "text", text, status: ended ? "completed" : "running" }],
      outcome: ended ? { status: status as TransportTerminalRunStatus, endReason: null, error: null, durationMs: 0 } : null,
    })],
    messageOffset: 0,
    activity: {modelActivity: null, turn, resumable: status === "cancelled" || status === "failed", status, endReason: null, error: null, launch: { modelConfigId: "demo/demo-model", reasoningEffort: null }, startedAt: "2026-10-27T00:00:00.000Z" },
    queuedMessages: [], contextUsage: null, outputs: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
  };
}
type Snapshot = ReturnType<typeof snapshot>;
const owned = (sessionId: number) => ({ kind: "session", toolCallId: `d${sessionId}`, turn: 1, inherited: false, label: `Agent${sessionId}`, status: null,
  startedAt: null, endedAt: null, sessionId, outstanding: false, subtasks: [] });
type Fixture = {
  states: Map<number, Snapshot>;
  /** 真正建立的订阅数：开发模式 StrictMode 挂载后立即中止的那次不算。 */
  attaches: Map<number, number>;
  connections: Map<number, Set<ServerResponse>>;
  statusConnections: Set<ServerResponse>;
  /** 推送新的完整状态；当前活动的状态变了时，同时经状态推送发出（与后端一致）。 */
  push: (id: number, state: Snapshot) => void;
  dropStreams: boolean;
  refuseStatus: boolean;
};
const test = base.extend<{ agent: Fixture }>({
  agent: async ({ page }, use) => {
    const fixture: Fixture = {
      // 501、502 是会话 100 派生的子 Agent（在它的看板上）：子会话详情只给自己派生的子 Agent 停止键。
      states: new Map([[100, { ...snapshot(null), background: { tasks: [owned(501), owned(502)] as never[], foregroundWaits: [] } }], [501, snapshot(1, "running")], [502, snapshot(2, "completed")]]),
      attaches: new Map(), connections: new Map(), statusConnections: new Set(),
      dropStreams: false, refuseStatus: false,
      push(id, state) {
        const before = fixture.states.get(id)?.activity?.status ?? null;
        fixture.states.set(id, state);
        // Session 长订阅：活动到终态也不断开。
        for (const response of fixture.connections.get(id) ?? []) response.write(frame(id, state));
        const after = state.activity?.status ?? null;
        if (after !== before) {
          for (const response of fixture.statusConnections) {
            response.write(`${JSON.stringify({ type: "changed", sessions: { [id]: { executionStatus: after, awaitingDecisions: 0, awaitingApprovals: 0, unread: false } } })}\n`);
          }
        }
      },
    };
    function frame(id: number, state: Snapshot) {
      return `data: ${JSON.stringify({ kind: "full", sessionId: id, state, mutations: [], revision: 0 })}\n\n`;
    }
    const server = createServer((req, res) => {
      res.setHeader("Access-Control-Allow-Origin", req.headers.origin ?? "*");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Trace-Id");
      if (req.method === "OPTIONS") { res.writeHead(204); res.end(); return; }
      if (req.url === "/session-feed/stream") {
        if (fixture.refuseStatus) { res.writeHead(503); res.end(); return; }
        res.writeHead(200, { "Content-Type": "application/x-ndjson", "Cache-Control": "no-store" });
        const sessions = Object.fromEntries([...fixture.states].map(([id, state]) => (
          [id, { executionStatus: state.activity?.status ?? null, awaitingDecisions: 0, awaitingApprovals: 0, unread: false }]
        )));
        res.write(`${JSON.stringify({ type: "full", sessions })}\n`);
        fixture.statusConnections.add(res);
        res.on("close", () => fixture.statusConnections.delete(res));
        return;
      }
      const id = Number(req.url!.split("/")[2]);
      const openedAt = Date.now();
      let endedByServer = false;
      fixture.attaches.set(id, (fixture.attaches.get(id) ?? 0) + 1);
      const connections = fixture.connections.get(id) ?? new Set();
      fixture.connections.set(id, connections);
      connections.add(res);
      res.on("close", () => {
        connections.delete(res);
        // 客户端几乎立刻中止：开发模式 StrictMode 的首次挂载，不算一次订阅。
        if (!endedByServer && Date.now() - openedAt < 300) fixture.attaches.set(id, fixture.attaches.get(id)! - 1);
      });
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
      res.write(frame(id, fixture.states.get(id)!));
      // 稍后才结束：StrictMode 的首次挂载要先被客户端中止，才能被上面的 close 回调排除。这次中止的早晚取决于首屏
      // 渲染的工作量（看板有条目时侧栏与停止键也要渲染，实测可到 20ms 以上）；服务端先断就会把它当成一次真订阅，
      // 所以留足余量。
      if (fixture.dropStreams) setTimeout(() => { endedByServer = true; res.end(); }, 150);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    await page.addInitScript(() => { localStorage.clear(); localStorage.setItem("cosir:last-workspace", JSON.stringify({ state: { workspaceId: 7 }, version: 0 })); });
    await page.route(`${origin}/workspaces`, route => route.fulfill({ json: [{ workspace_id: 7, name: "验收工作区", root_path: "/workspace", created_at: "", updated_at: "" }] }));
    const session = (id: number) => ({ session_id: id, workspace_id: 7, title: `会话${id}`, session_type: id === 100 ? "user" : "delegated",
      created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" });
    await page.route(`${origin}/workspaces/7/sessions`, route => route.fulfill({ json: [session(100)] }));
    await page.route(`${origin}/sessions/*`, route => {
      const id = Number(route.request().url().split("/").at(-1));
      return route.fulfill({ json: session(id) });
    });
    await page.route(`${origin}/session-feed/stream`, route => route.continue({ url: `http://127.0.0.1:${address.port}/session-feed/stream` }));
    await page.route(`${origin}/sessions/*/assistant/attach`, route => route.continue({ url: route.request().url().replace(origin, `http://127.0.0.1:${address.port}`) }));
    await page.goto("/sessions/100");
    await expect(page.getByRole("button", { name: "打开右侧面板" })).toBeVisible();
    try { await use(fixture); }
    finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  },
});
/** 在会话 100 的看板里进子会话详情（与看板行、「打开来源会话」同一条路：记下看板视图，再展开「后台任务」）。 */
async function open(page: Page, id: number) {
  await page.evaluate(async sessionId => {
    const boardPath = "/lib/background-tasks/board-view-store.ts";
    const dockPath = "/lib/dock/dock-store.ts";
    const { useBoardViewStore } = await import(boardPath);
    const { useDockStore } = await import(dockPath);
    useBoardViewStore.getState().open(100, { focus: { sessionId, title: `Agent${sessionId}` } });
    useDockStore.getState().show(100, "background-tasks");
  }, id);
}
const dock = (page: Page) => page.getByRole("complementary", { name: "右侧面板" });
/** 头部的停止只在子会话自己的 Run 在跑（含挂起）时出现：用它观察状态推送有没有跟上。 */
const stop = (page: Page) => dock(page).locator('[data-slot="board-child-header"]').getByRole("button", { name: "停止子 Agent" });

test("子会话详情跟随状态推送，收起再展开仍是最新，返回列表不取消 Run", async ({ page, agent }) => {
  await open(page, 501);
  await expect(stop(page)).toBeVisible();
  agent.push(501, snapshot(1, "failed"));
  await expect(stop(page)).toHaveCount(0);
  await page.getByRole("button", { name: "收起右侧面板", exact: true }).click();
  agent.push(501, snapshot(3, "running"));
  await page.getByRole("button", { name: "打开右侧面板", exact: true }).click();
  await expect(stop(page)).toBeVisible();
  await page.getByRole("button", { name: "返回后台任务", exact: true }).click();
  await expect(dock(page).locator('[data-slot="board-child-header"]')).toHaveCount(0);
  expect(agent.states.get(501)?.activity?.status).toBe("running");
});

// 目的：切标签不重建（D6）；潜在缺陷：切到别的顶层标签再切回，子会话详情卸载重挂、重新订阅并丢掉滚动。
test("切到别的标签再切回不重新订阅；返回列表再进入才是新的一次订阅", async ({ page, agent }) => {
  await open(page, 501);
  await expect(stop(page)).toBeVisible();
  await expect.poll(() => agent.attaches.get(501)).toBe(1);
  await dock(page).getByRole("button", { name: "添加内容" }).click();
  await page.getByRole("menuitem", { name: "文件" }).click();
  await expect(dock(page).getByRole("tab", { name: "文件" })).toHaveAttribute("aria-selected", "true");
  await dock(page).getByRole("tab", { name: "后台任务" }).click();
  await expect(stop(page)).toBeVisible();
  expect(agent.attaches.get(501)).toBe(1);
  await page.getByRole("button", { name: "返回后台任务", exact: true }).click();
  await open(page, 501);
  await expect(stop(page)).toBeVisible();
  // 按前端「订阅已打开」计数：替身服务按「300ms 内关闭」扣掉 StrictMode 重放的那次，快速再进入时会被一并扣掉。
  await expect.poll(() => openedSubscriptionCount(page, { surface: "background-tasks", sessionId: 501 })).toBe(2);
});

test("挂起继续订阅，SSE 状态变化刷新头部，后续新 Run 经同一订阅接续", async ({ page, agent }, testInfo) => {
  agent.push(501, snapshot(1, "suspended", "等待确认内容"));
  await open(page, 501);
  await expect.poll(() => agent.attaches.get(501)).toBe(1);
  await expect(stop(page)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("agent-waiting.png") });
  agent.push(501, snapshot(1, "running", "正在继续执行"));
  await expect(page.getByText("正在继续执行", { exact: true })).toBeVisible();
  agent.push(501, snapshot(1, "completed", "第一轮完成"));
  await expect(stop(page)).toHaveCount(0);
  await expect(page.getByText("第一轮完成", { exact: true })).toBeVisible();
  agent.push(501, snapshot(4, "running", "新轮次内容"));
  await expect(page.getByText("新轮次内容", { exact: true })).toBeVisible();
  await expect(stop(page)).toBeVisible();
  expect(agent.attaches.get(501)).toBe(1);
});

test("已停止的子 Session 也常驻订阅，恢复经同一订阅到达", async ({ page, agent }) => {
  agent.push(501, snapshot(1, "cancelled", "已停止的内容"));
  await open(page, 501);
  await expect(page.getByText("已停止的内容", { exact: true })).toBeVisible();
  await expect(stop(page)).toHaveCount(0);
  await expect.poll(() => agent.attaches.get(501)).toBe(1);
  agent.push(501, snapshot(1, "running", "恢复后的内容"));
  await expect(page.getByText("恢复后的内容", { exact: true })).toBeVisible();
  expect(agent.attaches.get(501)).toBe(1);
});

test("状态推送断开时头部保留上次的状态，重连后恢复", async ({ page, agent }) => {
  await open(page, 501);
  await expect(stop(page)).toBeVisible();
  agent.refuseStatus = true;
  for (const response of agent.statusConnections) response.end();
  // 断开期间保留上次值（运行中，停止仍在）。
  await page.waitForTimeout(500);
  await expect(stop(page)).toBeVisible();
  agent.states.set(501, snapshot(1, "completed"));
  agent.refuseStatus = false;
  // 重连后的整表帧带回断开期间的变化。
  await expect(stop(page)).toHaveCount(0, { timeout: 10_000 });
});

test("意外 EOF 与主对话同一套有限重连，首帧原地对齐，手动重试恢复完整预算", async ({ page, agent }) => {
  agent.dropStreams = true;
  await open(page, 501);  // 主 Session 页同样常驻订阅并会因断流给出自己的提示；这里只看子会话详情。
  const detail = dock(page);
  const exhausted = detail.getByText("本机后端连接多次中断，请重新同步恢复对话。", { exact: true });
  await expect(detail.getByText("阅读内容", { exact: true })).toBeVisible();
  await expect(exhausted).toBeVisible();
  // 首次订阅 + 5 次重连后停止；断流期间已显示的内容保留。
  expect(agent.attaches.get(501)).toBe(6);
  await expect(detail.getByText("阅读内容", { exact: true })).toBeVisible();
  await page.waitForTimeout(3_300);
  expect(agent.attaches.get(501)).toBe(6);
  await detail.getByRole("button", { name: "重新同步", exact: true }).click();
  await expect.poll(() => agent.attaches.get(501)).toBe(12);
  await expect(exhausted).toBeVisible();
});
