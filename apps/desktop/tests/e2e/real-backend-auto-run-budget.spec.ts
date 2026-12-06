import { expect, test } from "@playwright/test";

import { writeFileSync } from "node:fs";
import path from "node:path";

import { callTool, messageText, RealConversationBackend, type ModelRequest, type ModelScript } from "./real-conversation-backend";

/**
 * 真实集成：自动续跑额度（`core/workflow/auto_run_budget.py`）。两个侧栏会话互发 `session_send`：每条 `PING n` 都让
 * 收件方回一条 `PING n+1`。没有额度时会一直来回；有额度时，一方连续由别的会话开出的 Run 到 8 个就扣下下一条，整场
 * 停下。用户在扣着的会话里开口时，扣下的消息随新 Run 一并交给模型，额度重置。
 */

const LIMIT = 8;

function gate(open = false): { promise: Promise<void>; open: () => void } {
  let release = () => {};
  const promise = open ? Promise.resolve() : new Promise<void>((resolve) => { release = resolve; });
  return { promise, open: () => release() };
}

let a6Hold = gate(true);
let e3Hold = gate(true);
let f2Hold = gate(true);
let g1Hold = gate(true);

/** 委派结果里的子会话 id（模型只能从工具结果里知道它）。 */
function childIdIn(raw: ModelRequest): number {
  const found = raw.messages.map(messageText).join("\n").match(/"child_session_id":(\d+)/g);
  if (!found) throw new Error("没有子会话 id");
  return Number(found.at(-1)!.match(/(\d+)/)![1]);
}

const all = (raw: ModelRequest) => raw.messages.map(messageText).join("\n");

/** `<agent_message ... source_session_id="X">…PING n…`：从输入里取发送方与序号。 */
function ping(input: string): { from: number; n: number } | null {
  const found = input.match(/source_session_id="(\d+)"[\s\S]*?PING (\d+)/);
  return found ? { from: Number(found[1]), n: Number(found[2]) } : null;
}

const script: ModelScript = ({ input, toolResults, tools, raw }) => {
  // A4：父会话每收到一次汇报就给子会话回一句，子会话每次都汇报：父子互发。
  if (input.includes("A4-CHILD-TASK") || input.includes("A4-MORE")) return { content: "A4 子回复。" };
  if (input.includes("A4-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "A4子", message: "A4-CHILD-TASK 看看" }) ?? { content: "A4：委派了。" };
  if (input.includes("A4 子回复") && all(raw).includes("A4-START"))
    return callTool(tools, toolResults, "session_send", { session_id: childIdIn(raw), message: "A4-MORE 再看看" }) ?? { content: "A4：又问了一句。" };

  // A6：运行中排一条（⌘回车）再停止；之后后台结论到达。
  if (input.includes("A6-START"))
    return callTool(tools, toolResults, "execute_terminal", { intent: "等 gate-a6", command: "until [ -f gate-a6 ]; do sleep 0.1; done; echo gate-a6 done", background: true })
      ?? { content: "（不会说完）", hold: a6Hold.promise };
  if (input.includes("A6-AGAIN")) return { content: all(raw).includes("gate-a6 done") ? "A6：读到后台结论。" : "A6：没读到。" };
  if (input.includes("A6-QUEUED")) return { content: "A6：处理排着的那条。" };

  // A7 / E1：按用户要求开出全新会话；它完成后向提议方汇报。
  if (input.includes("A7-TASK")) return { content: "A7 开出的会话：做完了。" };
  if (input.includes("A7-START"))
    return callTool(tools, toolResults, "start_session", {
      title: "A7侧线", message: "A7-TASK 查一处", context: "fresh", initiation: "user_asked",
      background: "主线在重构调用方，这个侧线只查 b.py 的返回值是不是被当成了布尔值，不改主线文件。".repeat(2),
    }) ?? { content: "A7：开出了。" };

  // E2：带上下文委派的交接通知。
  if (input.includes("E2-CHILD")) return { content: "E2 子结论。" };
  if (input.includes("E2-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fork", agent_name: "E2子", message: "E2-CHILD 看看" }) ?? { content: "E2：委派了。" };

  // E3 / F1：B 会话停在模型里等停止；A 给停下的 B 发消息。
  if (input.includes("E3-HOLD")) return { content: "（不会说完）", hold: e3Hold.promise };
  const e3 = input.match(/E3-SEND (\d+)/);
  if (e3) return callTool(tools, toolResults, "session_send", { session_id: Number(e3[1]), message: "E3 来一句" }) ?? { content: "E3：发了。" };
  if (input.includes("E3 来一句")) return { content: "E3：B 不该被拉起来。" };

  // F2：重启时 A 停在模型里；重启后 B 给 A 发消息。
  if (input.includes("F2-HOLD")) return { content: "（不会说完）", hold: f2Hold.promise };
  const f2 = input.match(/F2-SEND (\d+)/);
  if (f2) return callTool(tools, toolResults, "session_send", { session_id: Number(f2[1]), message: "F2 来一句" }) ?? { content: "F2：发了。" };

  // G1：扣着的汇报随用户的话并入，之后撤回用户这一回合。
  if (input.includes("G1-CHILD")) return { content: "G1 子结论。" };
  if (input.includes("G1-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "G1子", message: "G1-CHILD 看看" }) ?? { content: "（不会说完）", hold: g1Hold.promise };

  const start = input.match(/PING-START (\d+)/);
  if (start) return callTool(tools, toolResults, "session_send", { session_id: Number(start[1]), message: "PING 1" }) ?? { content: "开始了。" };
  const received = input.includes("<agent_message") ? ping(input) : null;
  if (received)
    return callTool(tools, toolResults, "session_send", { session_id: received.from, message: `PING ${received.n + 1}` }) ?? { content: `回了 PING ${received.n + 1}` };
  return { content: "好的。" };
};

const backend = new RealConversationBackend();

test.describe.configure({ mode: "serial", timeout: 180_000 });

test.beforeAll(async () => {
  await backend.start(script, {
    logLevel: "info",
    childAgents: [{ agent_id: "worker", role: "干活", description: "只读查看", system_prompt: "只读。", allowed_tools: ["read_file"] }],
  });
});

test.afterAll(async () => {
  await backend.stop();
});

/** 连续由非主人开出的 Run 数（从最新往前数到主人开出的为止）。 */
function automaticStreak(runs: { opened_by: string }[]): number {
  let streak = 0;
  for (const run of [...runs].reverse()) {
    if (run.opened_by === "user" || run.opened_by === "deriver") break;
    streak += 1;
  }
  return streak;
}

/** 等会话有了 `count` 个 Run、且最新一个已落定：只看「最新一个已完成」会读到上一个 Run。 */
async function settledWith(sessionId: number, count: number): Promise<void> {
  await expect.poll(async () => {
    const runs = await backend.runs(sessionId);
    return runs.length >= count && !["running", "suspended"].includes(runs.at(-1)!.status);
  }, { timeout: 30_000 }).toBe(true);
}

/** 等两边都静下来：模型请求数在一段时间内不再增长、两边都没有活动 Run。 */
async function quiescent(sessions: number[]): Promise<void> {
  let last = -1;
  await expect.poll(async () => {
    const count = backend.modelRequests.length;
    const active = (await Promise.all(sessions.map((id) => backend.runs(id)))).some((runs) => ["running", "suspended"].includes(runs.at(-1)?.status ?? ""));
    const settled = count === last && !active;
    last = count;
    return settled;
  }, { timeout: 120_000, intervals: [1500] }).toBe(true);
}

test("A1/A3：两个侧栏会话互发，一方连续 8 个自动 Run 后扣下第 9 条，整场停下", async ({ page }) => {
  const a = await backend.unstartedSession();
  await backend.say(a, "A 先说一句");
  await settledWith(a, 1);
  const b = await backend.unstartedSession();
  expect(b).not.toBe(a);
  await backend.say(b, "B 先说一句");
  await settledWith(b, 1);

  await backend.say(a, `PING-START ${b}`);
  await quiescent([a, b]);

  const runsA = await backend.runs(a);
  const runsB = await backend.runs(b);
  const held = [a, b].filter((id) => backend.queue(id).some((m) => m.kind === "agent_message"));
  // ★ 恰有一方扣着消息，它的连续自动 Run 恰为上限；另一方没超过上限。
  expect(held).toHaveLength(1);
  const [heldId] = held;
  const heldRuns = heldId === a ? runsA : runsB;
  const otherRuns = heldId === a ? runsB : runsA;
  expect(automaticStreak(heldRuns)).toBe(LIMIT);
  expect(automaticStreak(otherRuns)).toBeLessThanOrEqual(LIMIT);
  expect(heldRuns.filter((run) => run.opened_by === "agent").every((run) => run.status === "completed")).toBe(true);
  expect(backend.logEvents("session_auto_run_held")).toBeGreaterThanOrEqual(1);

  // 界面：扣着的消息是一行「来自 X」，不带说明文字、没有编辑删除。
  await backend.route(page);
  await page.goto(`/sessions/${heldId}`);
  const waiting = page.locator('[data-role="agent-message"][data-waiting]');
  await expect(waiting).toHaveCount(1);
  await expect(waiting).toContainText("来自");
  await expect(waiting).not.toContainText("等待");
  await expect(waiting.getByRole("button", { name: /编辑|删除|立即发送/ })).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("a1-held-after-limit.png") });

  // A2：用户在扣着的一方开口，新 Run 由用户开出，扣下的 PING 一并交给模型，额度重置。
  const heldPing = JSON.stringify(backend.queue(heldId)[0].payload).match(/PING (\d+)/)![0];
  const before = backend.modelRequests.length;
  const runCount = heldRuns.length;
  await backend.say(heldId, "用户插一句：先停一停");
  await settledWith(heldId, runCount + 1);
  const after = await backend.runs(heldId);
  expect(after).toHaveLength(runCount + 1);
  expect(after.at(-1)!.opened_by).toBe("user");
  const request = backend.modelRequests.slice(before).find((r) => r.stream && JSON.stringify(r.messages).includes("用户插一句"));
  expect(request, "用户开出的 Run 请求了模型").toBeDefined();
  expect(JSON.stringify(request!.messages)).toContain(heldPing);
  expect(backend.queue(heldId)).toEqual([]);
  await expect(page.locator('[data-role="agent-message"][data-waiting]')).toHaveCount(0);
});

async function settledLatest(sessionId: number, count: number): Promise<{ status: string; opened_by: string; end_reason: string | null }[]> {
  await settledWith(sessionId, count);
  return backend.runs(sessionId);
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("A4：父子互发——子会话的 Run 都是派生方开的（不计额度），父会话由汇报开出的 Run 满 8 个后扣下", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "A4-START");
  await quiescent([parent]);
  const runs = await backend.runs(parent);
  expect(automaticStreak(runs)).toBe(LIMIT);
  expect(backend.queue(parent).map((m) => m.kind)).toEqual(["agent_message"]);
  const child = childIdIn(backend.requestsWith("A4-START").at(-1)!);
  const childRuns = await backend.runs(child);
  expect(childRuns.every((run) => run.opened_by === "deriver")).toBe(true);
  expect(childRuns).toHaveLength(LIMIT + 1);
});

test("A6：停止前用 ⌘回车排着的消息，不会被之后到达的后台结论借机开出 Run", async () => {
  test.skip(!backend.hasTerminalWorker, "需要本仓构建的 terminal-worker");
  a6Hold = gate();
  const session = await backend.unstartedSession();
  await backend.say(session, "A6-START");
  await expect.poll(() => backend.requestsWith("A6-START").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  await backend.say(session, "A6-QUEUED 之后再做", { queue: true });
  await backend.api.post(`/sessions/${session}/cancel`);
  a6Hold.open();
  await settledWith(session, 1);
  writeFileSync(path.join(backend.workspaceRoot, "gate-a6"), "");
  await expect.poll(() => backend.queue(session).map((m) => m.kind), { timeout: 30_000 }).toEqual(["user_input", "background_result"]);
  await pause(1500);
  // ★ 触发这次推进的是后台结论，不是主人：哪怕排着用户的消息也不开 Run。
  expect(await backend.runs(session)).toHaveLength(1);

  await backend.say(session, "A6-AGAIN");
  const runs = await settledLatest(session, 2);
  expect(runs[1].opened_by).toBe("user");
  expect(backend.requestsWith("A6-AGAIN").some((r) => all(r).includes("gate-a6 done"))).toBe(true);
  // 停止前排着的那条（next_run）等这个 Run 结束后接续。
  await settledWith(session, 3);
  expect(backend.queue(session)).toEqual([]);
});

test("A7 / E1：按要求开出的会话，任务说明是带 relation=\"started\" 的用户输入，首个 Run 计为别的会话开出；它的汇报开出提议方的 Run", async () => {
  const proposer = await backend.unstartedSession();
  await backend.say(proposer, "A7-START");
  await settledWith(proposer, 1);
  let started = 0;
  await expect.poll(async () => (started = (await backend.sessions()).find((s) => s.title === "A7侧线" || s.session_id !== proposer && JSON.stringify(s).includes("A7"))?.session_id ?? 0)).toBeGreaterThan(0);
  void started;
  const brief = backend.requestsWith("A7-TASK").find((r) => !all(r).includes("A7-START"))!;
  expect(brief).toBeDefined();
  expect(all(brief)).toMatch(/<user_input[^>]*relation="started"[^>]*>[\s\S]*A7-TASK/);
  await settledWith(proposer, 2);
  const runs = await backend.runs(proposer);
  expect(runs[1].opened_by).toBe("agent");
});

test("E2：带上下文委派的交接通知说用户能打开阅读、不能回复", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "E2-START");
  await settledWith(parent, 2);
  const child = backend.requestsWith("E2-CHILD").find((r) => all(r).includes("background child"))!;
  expect(all(child)).toContain("the user can open this conversation to read it but cannot reply");
});

let e3B = 0;
let e3A = 0;

test("E3：A 给已被用户停止的 B 发消息——B 不被拉起，消息扣着", async () => {
  e3Hold = gate();
  e3B = await backend.unstartedSession();
  await backend.say(e3B, "E3-HOLD");
  await expect.poll(() => backend.requestsWith("E3-HOLD").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);
  await backend.api.post(`/sessions/${e3B}/cancel`);
  e3Hold.open();
  await expect.poll(async () => (await backend.runs(e3B)).at(-1)?.status).toBe("cancelled");
  e3A = await backend.unstartedSession();
  await backend.say(e3A, `E3-SEND ${e3B}`);
  await settledWith(e3A, 1);
  await expect.poll(() => backend.queue(e3B).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  await pause(1500);
  expect(await backend.runs(e3B)).toHaveLength(1);
});

test("E3（计划 5.1）：session_send 的结果如实说明消息被扣着，而不是「会开出新 Run」", async () => {
  const sent = backend.requestsWith(`E3-SEND ${e3B}`).at(-1)!;
  const result = sent.messages.filter((m) => m.role === "tool").map(messageText).find((t) => t.includes('"status":"delivered"'))!;
  expect(result).not.toContain("starts a new run");
  expect(result).toContain("does not start on its own");
});

let f2A = 0;

test("F1 / F2 / F3：重启后扣着的消息仍扣着；重启收敛掉的 Run 之后，别的会话的消息也扣着", async () => {
  // F2 的前置：A 停在模型里时重启。
  f2Hold = gate();
  f2A = await backend.unstartedSession();
  await backend.say(f2A, "F2-HOLD");
  await expect.poll(() => backend.requestsWith("F2-HOLD").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(1);

  await backend.restart();
  f2Hold.open();
  // F2：重启把运行中的 Run 收敛为 cancelled。
  await expect.poll(async () => (await backend.runs(f2A)).at(-1)?.status, { timeout: 30_000 }).toBe("cancelled");
  // F1：E3 里扣下的消息重启后仍扣着（actor 拉起后把它当新消息再判定一次，额度仍为 0）。
  await pause(2000);
  expect(backend.queue(e3B).map((m) => m.kind)).toEqual(["agent_message"]);
  expect(await backend.runs(e3B)).toHaveLength(1);

  const b = await backend.unstartedSession();
  await backend.say(b, `F2-SEND ${f2A}`);
  await settledWith(b, 1);
  // 重启给被中断的会话留一条通知（只唤醒活动 Run，不开 Run）；B 的消息扣在它后面。
  await expect.poll(() => backend.queue(f2A).map((m) => m.kind), { timeout: 30_000 }).toEqual(["notice", "agent_message"]);
  await pause(1500);
  expect(await backend.runs(f2A)).toHaveLength(1);
});

test("G1 / G2：撤回收下扣着汇报的用户回合，汇报保留；删除会话时它的队列一起删掉", async ({ page }) => {
  g1Hold = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "G1-START");
  await expect.poll(() => backend.requestsWith("G1-START").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  await backend.api.post(`/sessions/${parent}/cancel`);
  g1Hold.open();
  await settledWith(parent, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);

  await backend.route(page);
  await page.goto(`/sessions/${parent}`);
  await backend.say(parent, "G1-SAY 看看结论");
  await settledWith(parent, 2);
  const bubble = page.locator('[data-role="user"]').filter({ hasText: "G1-SAY 看看结论" });
  await bubble.hover();
  await bubble.getByRole("button", { name: "撤回", exact: true }).click();
  await expect(bubble).toHaveCount(0, { timeout: 15_000 });
  // 撤回把正文放回输入框。
  await expect(page.getByLabel("消息输入")).toContainText("G1-SAY 看看结论");
  const observation = await (await backend.api.get(`/sessions/${parent}/observation`)).json() as { messages: { kind: string | null; withdrawn: boolean }[] };
  const reports = observation.messages.filter((m) => m.kind === "agent_message");
  expect(reports.length).toBeGreaterThanOrEqual(1);
  expect(reports.every((m) => !m.withdrawn)).toBe(true);
  await expect(page.locator('[data-slot="agent-message"]').filter({ hasText: "G1子" })).toHaveCount(1);

  // G2：删除有扣着消息的会话（E3 的 B），队列一起删掉。
  expect(backend.queue(e3B)).not.toEqual([]);
  const deleted = await backend.api.delete(`/sessions/${e3B}`);
  expect(deleted.ok(), await deleted.text()).toBe(true);
  expect(backend.queue(e3B)).toEqual([]);
});
