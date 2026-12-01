import { writeFileSync } from "node:fs";
import path from "node:path";

import { expect, test } from "@playwright/test";

import { callTool, messageText, RealConversationBackend, type ModelRequest, type ModelScript } from "./real-conversation-backend";

/**
 * 真实集成：停止之后的后台结论、汇报节奏与 `session_stop` 的收回，真实后端 + 真实 Terminal Worker。后台命令写成
 * 「工作区里出现 gate 文件才结束」，用例 touch 文件即放行。
 */

function gate(open = false): { promise: Promise<void>; open: () => void } {
  let release = () => {};
  const promise = open ? Promise.resolve() : new Promise<void>((resolve) => { release = resolve; });
  return { promise, open: () => release() };
}

let b2Hold = gate(true);
let c2Grand = gate(true);
let b3Child = gate(true);
let b4Child = gate(true);
let b4Parent = gate(true);
let b5ChildStarted = gate(true);
let b5ChildAnswer = gate(true);
let b6Child = gate(true);
let b6Parent = gate(true);
let b7Child = gate(true);
let d3Child = gate(true);
let c3ChildAnswer = gate(true);
let c3GreatGrand = gate(true);
let r1Grand = gate(true);
let r3Grand = gate(true);
let r2Grand = gate(true);

/** 停下时的提醒（finish_reminder）就是这一步请求的最后一条消息。 */
const REMINDER = "You are about to finish";
const remindedNow = (raw: ModelRequest) => messageText(raw.messages.at(-1)!).includes(REMINDER);

const waitFor = (file: string) => `until [ -f ${file} ]; do sleep 0.1; done; echo ${file} done`;
const background = (file: string) => ({ intent: `等 ${file}`, command: waitFor(file), background: true });

/** 委派结果里的子会话 id（模型只能从工具结果里知道它）。 */
function childIdIn(raw: ModelRequest): number {
  const found = raw.messages.map(messageText).join("\n").match(/"child_session_id":(\d+)/g);
  if (!found) throw new Error("没有子会话 id");
  return Number(found.at(-1)!.match(/(\d+)/)![1]);
}

const script: ModelScript = ({ input, toolResults, tools, raw }) => {
  // R1：子会话派了孙会话就想停下——被提醒一次，改用 wait_messages 等；孙会话汇报叫醒它，交出最终汇报。
  if (input.includes("R1-GRAND-TASK")) return { content: "R1 孙结论。", hold: r1Grand.promise };
  if (input.includes("R1 孙结论")) return { content: "R1 子：最终结论。" };
  if (input.includes("R1-CHILD-TASK")) {
    const step = callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "R1孙", message: "R1-GRAND-TASK 看看" });
    if (step) return step;
    if (remindedNow(raw)) return { toolCall: { name: "wait_messages", args: {} } };
    return { content: "R1 子：先交一版。" };
  }
  if (input.includes("R1-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "R1子", message: "R1-CHILD-TASK 带人" }) ?? { content: "R1：委派了。" };

  // D4/D5/D6：子会话答完、孙会话的后台命令还在跑，父会话在等它——用户停掉子会话、孙会话或那条命令，父会话都被叫醒。
  if (input.includes("D4-GRAND-TASK")) return callTool(tools, toolResults, "execute_terminal", background("gate-d4")) ?? { content: "D4 孙：命令在后台。" };
  if (input.includes("D4-CHILD-TASK"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "D4孙", message: "D4-GRAND-TASK 看看" })
      ?? { content: "D4 子：先交一版。" };
  if (input.includes("D4-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "D4子", message: "D4-CHILD-TASK 带人" }) ?? { content: "D4：委派了。" };
  if (input.includes("D4-WAIT")) return callTool(tools, toolResults, "wait_messages", {}) ?? { content: "D4：等完了。" };

  // R2：子会话被提醒后不等、只回一句短话——只有最后一条回复进汇报，前面的完整答复不在里面。
  if (input.includes("R2-GRAND-TASK")) return { content: "R2 孙结论。", hold: r2Grand.promise };
  if (input.includes("R2-CHILD-TASK")) {
    const step = callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "R2孙", message: "R2-GRAND-TASK 看看" });
    if (step) return step;
    if (remindedNow(raw)) return { content: "R2 子：不等了。" };
    return { content: "R2 子：第一版完整答复。" };
  }
  if (input.includes("R2-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "R2子", message: "R2-CHILD-TASK 带人" }) ?? { content: "R2：委派了。" };

  // R3：子会话不理提醒、交了中间汇报；父会话等它时用户停掉孙会话——子会话开 Run 收尾，交最终汇报叫醒父会话。
  if (input.includes("R3-GRAND-TASK")) return { content: "R3 孙结论。", hold: r3Grand.promise };
  if (input.includes("R3-CHILD-TASK")) {
    if (raw.messages.map(messageText).join("\n").includes("The user stopped session")) return { content: "R3 子：孙会话被停了，先交现有的。" };
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "R3孙", message: "R3-GRAND-TASK 看看" })
      ?? { content: "R3 子：先交一版。" };
  }
  if (input.includes("R3-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "R3子", message: "R3-CHILD-TASK 带人" }) ?? { content: "R3：委派了。" };
  if (input.includes("R3-WAIT")) return callTool(tools, toolResults, "wait_messages", {}) ?? { content: "R3：等完了。" };
  if (input.includes("R3 子：孙会话被停了")) return { content: "R3：收到收尾汇报。" };

  // B2：主会话起后台命令后停在模型里，等用户停止。
  if (input.includes("B2-START"))
    return callTool(tools, toolResults, "execute_terminal", background("gate-b2")) ?? { content: "（不会说完）", hold: b2Hold.promise };
  if (input.includes("B2-AGAIN"))
    return { content: raw.messages.map(messageText).join("\n").includes("gate-b2 done") ? "B2：读到了后台结论。" : "B2：没读到后台结论。" };

  // C2：父委派子，子委派孙后立刻交一版；孙停在模型里。
  if (input.includes("C2-GRAND-TASK")) return { content: "孙结论：没问题。", hold: c2Grand.promise };
  if (input.includes("C2-CHILD-TASK"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "C2孙", message: "C2-GRAND-TASK 看一处" })
      ?? { content: "子：先交一版。" };
  if (input.includes("孙结论")) return { content: "子：最终结论。" };
  if (input.includes("C2-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "C2子", message: "C2-CHILD-TASK 带人查" })
      ?? { content: "C2：委派了。" };

  // D1：父委派子，子起后台命令后答复（中间结果）；之后父用 session_stop 停它。
  if (input.includes("D1-CHILD-TASK"))
    return callTool(tools, toolResults, "execute_terminal", background("gate-d1")) ?? { content: "子：命令在后台跑着。" };
  if (input.includes("D1-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "D1子", message: "D1-CHILD-TASK 跑个命令" })
      ?? { content: "D1：委派了。" };
  if (input.includes("D1-STOP")) return callTool(tools, toolResults, "session_stop", { session_id: childIdIn(raw) }) ?? { content: "D1：停了。" };

  // B3：父会话委派后自己失败（模型 500）；子会话随后汇报。
  if (input.includes("B3-CHILD")) return { content: "B3 子结论。", hold: b3Child.promise };
  if (input.includes("B3-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "B3子", message: "B3-CHILD 看看" }) ?? { fail: 500 };
  if (input.includes("B3-AGAIN")) return { content: raw.messages.map(messageText).join("\n").includes("B3 子结论") ? "B3：读到汇报。" : "B3：没读到。" };

  // B4：父会话停止后恢复，恢复的 Run 完成；之后子会话汇报照常开 Run。
  if (input.includes("B4-CHILD")) return { content: "B4 子结论。", hold: b4Child.promise };
  if (input.includes("B4-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "B4子", message: "B4-CHILD 看看" })
      ?? { content: "B4：委派了。", hold: b4Parent.promise };

  // B5：父会话在 wait_messages 上等；子会话的汇报唤醒同一个 Run（子会话答复停在模型里，直到父会话挂起）。
  if (input.includes("B5-CHILD-TASK")) {
    b5ChildStarted.open();
    return { content: "B5 子结论。", hold: b5ChildAnswer.promise };
  }
  if (input.includes("B5-START")) {
    const step = callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "B5子", message: "B5-CHILD-TASK 看看" });
    if (step) return step;
    const wait = callTool(tools, toolResults, "wait_messages", {}, 1);
    if (wait) return { ...wait, hold: b5ChildStarted.promise };
    return { content: raw.messages.map(messageText).join("\n").includes("B5 子结论") ? "B5：收到汇报。" : "B5：没收到。" };
  }

  // 计划 5.2：子会话答完、只剩后台命令在跑时，父会话的 wait_messages 应当能等它。
  if (input.includes("W2-CHILD-TASK")) return callTool(tools, toolResults, "execute_terminal", background("gate-w2")) ?? { content: "W2 子：命令在后台。" };
  if (input.includes("W2-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "W2子", message: "W2-CHILD-TASK 跑" })
      ?? { content: "W2：委派了。" };
  if (input.includes("W2-WAIT")) return callTool(tools, toolResults, "wait_messages", {}) ?? { content: "W2：等完了。" };

  // B6 途中并入：汇报并进运行中的 Run 后，模型这一步的最新输入就是那条汇报。
  if (input.includes("B6 子结论") && raw.messages.map(messageText).join("\n").includes("B6-START")) return { content: "B6：途中读到汇报。" };
  // B6：汇报到达时父会话还在运行（停在模型里，之后还有一步工具调用）：并进当前回复。
  if (input.includes("B6-CHILD")) return { content: "B6 子结论。", hold: b6Child.promise };
  if (input.includes("B6-START")) {
    const step = callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "B6子", message: "B6-CHILD 看看" });
    if (step) return step;
    if (toolResults === 1) return { toolCall: { name: "read_file", args: { path: "b.py" } }, hold: b6Parent.promise };
    return { content: raw.messages.map(messageText).join("\n").includes("B6 子结论") ? "B6：途中读到汇报。" : "B6：没读到。" };
  }

  // B7：用户停止委派子会话（运行中），它的孙会话（后台命令在跑）一并收回。
  if (input.includes("B7-GRAND-TASK")) return callTool(tools, toolResults, "execute_terminal", background("gate-b7")) ?? { content: "B7 孙：命令在后台。" };
  if (input.includes("B7-CHILD-TASK"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "B7孙", message: "B7-GRAND-TASK 跑" })
      ?? { content: "B7 子：交一版。", hold: b7Child.promise };
  if (input.includes("B7-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "B7子", message: "B7-CHILD-TASK 带人" }) ?? { content: "B7：委派了。" };

  // C3：子 → 孙 → 曾孙；子会话答复时孙会话已空闲、曾孙会话还在跑。
  if (input.includes("C3-GG-TASK")) return { content: "C3 曾孙结论。", hold: c3GreatGrand.promise };
  if (input.includes("C3-GRAND-TASK"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "C3曾孙", message: "C3-GG-TASK 看" }) ?? { content: "C3 孙：交一版。" };
  if (input.includes("C3-CHILD-TASK"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "C3孙", message: "C3-GRAND-TASK 带人" })
      ?? { content: "C3 子：交一版。", hold: c3ChildAnswer.promise };
  if (input.includes("C3-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "lead", agent_name: "C3子", message: "C3-CHILD-TASK 带人" }) ?? { content: "C3：委派了。" };

  // C5：中间汇报扣着时删除子会话。
  if (input.includes("C5-CHILD-TASK")) return callTool(tools, toolResults, "execute_terminal", background("gate-c5")) ?? { content: "C5 子：命令在后台。" };
  if (input.includes("C5-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "runner", agent_name: "C5子", message: "C5-CHILD-TASK 跑" }) ?? { content: "C5：委派了。" };

  // D2：下游都停了时 session_stop 什么也不做。
  if (input.includes("D2-CHILD")) return { content: "D2 子结论。" };
  if (input.includes("D2-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "D2子", message: "D2-CHILD 看看" }) ?? { content: "D2：委派了。" };
  if (input.includes("D2-STOP")) return callTool(tools, toolResults, "session_stop", { session_id: childIdIn(raw) }) ?? { content: "D2：试过了。" };

  // D3：收回之后派生方是主人，照样能把子会话再拉起来。
  if (input.includes("D3-FOLLOW")) return { content: "D3 子：跟进完成。" };
  if (input.includes("D3-CHILD-TASK")) return { content: "D3 子结论。", hold: d3Child.promise };
  if (input.includes("D3-START"))
    return callTool(tools, toolResults, "delegate_task", { context: "fresh", child_agent_id: "worker", agent_name: "D3子", message: "D3-CHILD-TASK 看看" }) ?? { content: "D3：委派了。" };
  if (input.includes("D3-STOP")) return callTool(tools, toolResults, "session_stop", { session_id: childIdIn(raw) }) ?? { content: "D3：停了。" };
  if (input.includes("D3-SEND")) return callTool(tools, toolResults, "session_send", { session_id: childIdIn(raw), message: "D3-FOLLOW 再看一眼" }) ?? { content: "D3：发了。" };

  if (input.includes("<agent_message")) {
    const all = raw.messages.map(messageText).join("\n");
    return { content: `父收到 ${(all.match(/report="/g) ?? []).length} 条汇报。` };
  }
  return { content: "好的。" };
};

const backend = new RealConversationBackend();

test.describe.configure({ mode: "serial", timeout: 120_000 });

test.beforeAll(async () => {
  await backend.start(script, {
    logLevel: "info",
    // C3 要三层派生（子 → 孙 → 曾孙）。
    env: { AGENT_MAX_DERIVATION_DEPTH: "3" },
    childAgents: [
      { agent_id: "lead", role: "带队", description: "再派一个下级", system_prompt: "你可以委派下级。", allowed_tools: ["delegate_task", "wait_messages"] },
      { agent_id: "worker", role: "干活", description: "只读查看", system_prompt: "只读。", allowed_tools: ["read_file"] },
      { agent_id: "runner", role: "跑命令", description: "跑后台命令", system_prompt: "跑命令。", allowed_tools: ["execute_terminal"] },
    ],
  });
});

test.afterAll(async () => {
  await backend.stop();
});

test.beforeEach(() => {
  test.skip(!backend.hasTerminalWorker, "需要本仓构建的 terminal-worker（cargo build）");
});

async function settledWith(sessionId: number, count: number): Promise<void> {
  await expect.poll(async () => {
    const runs = await backend.runs(sessionId);
    return runs.length >= count && !["running", "suspended"].includes(runs.at(-1)!.status);
  }, { timeout: 30_000 }).toBe(true);
}

const touch = (file: string) => writeFileSync(path.join(backend.workspaceRoot, file), "");

/** `parent` 派生出的会话 id：读父会话观测里委派调用的结果行。 */
async function derivedOf(parent: number): Promise<number> {
  const body = await (await backend.api.get(`/sessions/${parent}/observation`)).json() as { messages: unknown[] };
  const found = JSON.stringify(body.messages).match(/child_session_id\\?":(\d+)/);
  return found ? Number(found[1]) : 0;
}

test("B2：用户停止后，后台终端命令照常跑完，结论扣在队列里、看板当场显示已完成；用户再开口时一并交给模型", async ({ page }) => {
  b2Hold = gate();
  const session = await backend.unstartedSession();
  await backend.route(page);
  await page.goto(`/sessions/${session}`);
  await backend.say(session, "B2-START 跑个后台命令");
  await expect.poll(() => backend.requestsWith("B2-START").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  await backend.api.post(`/sessions/${session}/cancel`);
  b2Hold.open();
  await settledWith(session, 1);
  expect((await backend.runs(session)).map((r) => [r.status, r.end_reason])).toEqual([["cancelled", "user_cancelled"]]);

  const requests = backend.modelRequests.length;
  touch("gate-b2");
  await expect.poll(() => backend.queue(session).map((m) => m.kind), { timeout: 30_000 }).toEqual(["background_result"]);
  await page.waitForTimeout(1500);
  // ★ 结论扣着：不开 Run、不请求模型。
  expect(await backend.runs(session)).toHaveLength(1);
  expect(backend.modelRequests.length).toBe(requests);
  // ★ 结论扣着也不让看板停在「收尾中」：会话空闲，卡片按结论当场落定。
  await page.getByRole("region", { name: "后台任务" }).getByRole("button", { name: "1 已结束" }).click({ timeout: 15_000 });
  const board = page.getByRole("complementary", { name: "工作台" });
  await expect(board.locator("[data-background-task]")).toHaveAttribute("data-status", "completed");
  await expect(board.getByText("收尾中")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("b2-background-result-held.png") });

  await backend.say(session, "B2-AGAIN 怎么样了");
  await settledWith(session, 2);
  const runs = await backend.runs(session);
  expect(runs.at(-1)!.opened_by).toBe("user");
  await expect(page.getByText("B2：读到了后台结论。")).toBeVisible({ timeout: 30_000 });
  expect(backend.queue(session)).toEqual([]);
  await page.screenshot({ path: test.info().outputPath("b2-after-user-speaks.png") });
});

test("C2：子会话交出第一版时孙会话还在，汇报是中间结果、不拉起父会话；孙会话完成后父会话一个 Run 收下两条", async () => {
  c2Grand = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "C2-START");
  await settledWith(parent, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  const held = backend.queue(parent)[0].payload as { source: { report: { intermediate: boolean } } };
  // ★ 子会话答复时孙会话还没了结：中间结果。
  expect(held.source.report.intermediate).toBe(true);
  expect(await backend.runs(parent)).toHaveLength(1);

  c2Grand.open();
  await settledWith(parent, 2);
  const runs = await backend.runs(parent);
  expect(runs).toHaveLength(2);
  expect(runs[1].opened_by).toBe("agent");
  const last = backend.modelRequests.filter((r) => r.stream && JSON.stringify(r.messages).includes("C2-START")).at(-1)!;
  const seen = last.messages.map(messageText).join("\n");
  expect(seen).toContain('report="intermediate"');
  expect(seen).toContain('report="final"');
  // ★ 中间汇报点名还在跑什么，并说清不是结论；最终汇报说名下已经没有在跑的。
  expect(seen).toContain("still running (C2孙)");
  expect(seen).toContain("do not present it as its conclusion");
  expect(seen).toContain("nothing left running");
  expect(backend.queue(parent)).toEqual([]);
});

test("D1：子会话空闲、后台命令还在跑，父会话 session_stop 照样收回；命令被撤销，子会话不再汇报", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "D1-START");
  await settledWith(parent, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  const child = await derivedOf(parent);
  expect(child).toBeGreaterThan(0);
  await settledWith(child, 1);

  await backend.say(parent, "D1-STOP 停掉它");
  await settledWith(parent, 2);
  const stopResult = backend.modelRequests.filter((r) => r.stream && JSON.stringify(r.messages).includes("D1-STOP")).at(-1)!;
  // ★ 空闲但下游有工作：照样收回，并如实说明。
  expect(JSON.stringify(stopResult.messages)).toContain("was idle, with work still running below it");

  const childRuns = (await backend.runs(child)).length;
  touch("gate-d1");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  expect(await backend.runs(child)).toHaveLength(childRuns);
  expect(backend.queue(child)).toEqual([]);
  expect(backend.queue(parent)).toEqual([]);
});

test("B3：父会话失败后，子会话的汇报扣着；用户再开口时一并收下", async () => {
  b3Child = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "B3-START");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 60_000 }).toBe("failed");
  b3Child.open();
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  // ★ 上一个 Run 失败：额度为 0，汇报不开 Run。
  expect((await backend.runs(parent)).map((r) => r.status)).toEqual(["failed"]);

  await backend.say(parent, "B3-AGAIN");
  await settledWith(parent, 2);
  expect((await backend.runs(parent)).at(-1)!.opened_by).toBe("user");
  expect(backend.requestsWith("B3-AGAIN").some((r) => JSON.stringify(r.messages).includes("B3 子结论"))).toBe(true);
});

test("B4：停止后恢复，恢复的 Run 完成；之后的汇报照常开 Run", async () => {
  b4Child = gate();
  b4Parent = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "B4-START");
  await expect.poll(() => backend.requestsWith("B4-START").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  await backend.api.post(`/sessions/${parent}/cancel`);
  b4Parent.open();
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status).toBe("cancelled");
  const resumed = await backend.api.post(`/sessions/${parent}/resume`);
  expect(resumed.ok(), await resumed.text()).toBe(true);
  await settledWith(parent, 1);
  expect((await backend.runs(parent)).map((r) => r.status)).toEqual(["completed"]);

  b4Child.open();
  // ★ 恢复后最新的 Run 是完成的：汇报照常开出新 Run。
  await settledWith(parent, 2);
  const runs = await backend.runs(parent);
  expect(runs).toHaveLength(2);
  expect(runs[1].opened_by).toBe("agent");
});

test("B5：父会话挂起等待时，汇报唤醒同一个 Run，不开新 Run", async () => {
  b5ChildStarted = gate();
  b5ChildAnswer = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "B5-START");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 30_000 }).toBe("suspended");
  b5ChildAnswer.open();
  await settledWith(parent, 1);
  const runs = await backend.runs(parent);
  expect(runs).toHaveLength(1);
  expect(runs[0].status).toBe("completed");
  expect(runs[0].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
  expect(backend.requestsWith("B5-START").some((r) => JSON.stringify(r.messages).includes("B5 子结论"))).toBe(true);
});

test("计划 5.2：子会话答完、只剩后台命令在跑时，父会话 wait_messages 照样挂起等它，命令结束后被最终汇报叫醒", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "W2-START");
  await settledWith(parent, 1);
  const child = await derivedOf(parent);
  await settledWith(child, 1);
  await backend.say(parent, "W2-WAIT");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 10_000 }).toBe("suspended");
  touch("gate-w2");
  await settledWith(child, 2);
  // ★ 用户这句话开出第二个 Run，排在前面的中间汇报随它并入；这个 Run 被最终汇报唤醒、走完，不再开新 Run。
  await settledWith(parent, 2);
  const runs = await backend.runs(parent);
  expect(runs).toHaveLength(2);
  expect(runs[1].opened_by).toBe("user");
  expect(runs[1].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
  const waitRequest = backend.requestsWith("W2-WAIT")[0].messages.map(messageText).join("\n");
  expect(waitRequest).toContain('report="intermediate"');
  expect(backend.requestsWith("W2-WAIT").at(-1)!.messages.map(messageText).join("\n")).toContain('report="final"');
});

test("R1：子会话派了孙会话就想停下——被提醒一次、改用 wait_messages 等，孙会话汇报后交出最终汇报；侧栏会话不提醒", async () => {
  r1Grand = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "R1-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  await expect.poll(async () => (await backend.runs(child)).at(-1)?.status, { timeout: 30_000 }).toBe("suspended");
  const childReminders = backend.requestsWith("R1-CHILD-TASK").filter(remindedNow);
  expect(childReminders).toHaveLength(1);
  // ★ 侧栏会话停下时名下也有没了结的子会话，但不提醒。
  expect(backend.requestsWith("R1-START").some((r) => JSON.stringify(r.messages).includes(REMINDER))).toBe(false);
  // 挂起期间什么也没交给父会话。
  expect(backend.queue(parent)).toEqual([]);

  r1Grand.open();
  await settledWith(child, 1);
  const childRuns = await backend.runs(child);
  expect(childRuns).toHaveLength(1);
  expect(childRuns[0].status).toBe("completed");
  expect(childRuns[0].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
  await settledWith(parent, 2);
  const seen = backend.requestsWith("R1 子：最终结论").at(-1)!.messages.map(messageText).join("\n");
  expect(seen).toContain('report="final"');
  expect(seen).not.toContain("R1 子：先交一版");
});

test("R2：子会话被提醒后不等、只回一句短话——汇报只有这一句（只汇报最后一条回复，提醒因此要它重写完整答复）", async () => {
  r2Grand = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "R2-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  await settledWith(child, 1);
  const reminders = backend.requestsWith("R2-CHILD-TASK").filter(remindedNow);
  expect(reminders).toHaveLength(1);
  expect(messageText(reminders[0].messages.at(-1)!)).toContain("Only your last reply is reported");
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  const held = backend.queue(parent)[0].payload as { text: string; source: { report: { intermediate: boolean } } };
  // ★ 汇报就是提醒之后那一句；前面的完整答复不进汇报。
  expect(held.text).toBe("R2 子：不等了。");
  expect(held.source.report.intermediate).toBe(true);
  r2Grand.open();
  await settledWith(child, 2);
});

test("D4：子会话只交了中间汇报、孙会话还在跑，父会话在等它；委派子会话不能单独删除，用户停掉它，父会话收到停止通知被叫醒", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "D4-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  let grand = 0;
  await expect.poll(async () => (grand = await derivedOf(child)), { timeout: 30_000 }).toBeGreaterThan(0);
  // 孙会话的 Run 落定、后台命令还挂着：子会话答完了，但下级还在跑。
  await settledWith(grand, 1);
  await settledWith(child, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  await backend.say(parent, "D4-WAIT");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 30_000 }).toBe("suspended");

  // ★ 委派子会话归派生方所有、随它删除：单独删被拒，父会话照旧在等。
  const deleted = await backend.api.delete(`/sessions/${child}`);
  expect(deleted.status()).toBe(409);
  expect((await deleted.json()).detail.code).toBe("SESSION_NOT_DELETABLE");
  expect((await backend.runs(parent)).at(-1)?.status).toBe("suspended");

  // ★ 子会话的 Run 早已落定，但下级还在跑，仍算没了结：用户停掉它（连同下游收回），要通知在等的父会话。
  const stopped = await backend.api.post(`/sessions/${child}/cancel`);
  expect(stopped.status()).toBe(202);
  await settledWith(parent, 2);
  const runs = await backend.runs(parent);
  expect(runs[1].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
  const seen = backend.requestsWith("D4-WAIT").at(-1)!.messages.map(messageText).join("\n");
  expect(seen).toContain("The user stopped session");
});


test("D5：同样的等待链，用户停掉空闲的孙会话（只剩后台命令在跑）：子会话开 Run 收尾、交最终汇报，父会话被叫醒", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "D4-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  let grand = 0;
  await expect.poll(async () => (grand = await derivedOf(child)), { timeout: 30_000 }).toBeGreaterThan(0);
  await settledWith(grand, 1);
  await settledWith(child, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  await backend.say(parent, "D4-WAIT");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 30_000 }).toBe("suspended");

  // ★ 孙会话空闲、没有 Run 可落定：停止只收回它的命令，停止通知照样交给子会话，子会话开 Run 收尾。
  expect((await backend.api.post(`/sessions/${grand}/cancel`)).status()).toBe(202);
  await settledWith(child, 2);
  expect((await backend.runs(grand))).toHaveLength(1);
  // ★ 子会话的最终汇报叫醒在等的父会话。
  await settledWith(parent, 2);
  const runs = await backend.runs(parent);
  expect(runs[1].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
});

test("D6：同样的等待链，用户在侧栏单停孙会话的后台命令：孙会话与子会话各自开 Run 交最终汇报，父会话被叫醒", async ({ page }) => {
  const parent = await backend.unstartedSession();
  await backend.route(page);
  await page.goto(`/sessions/${parent}`);
  await backend.say(parent, "D4-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  let grand = 0;
  await expect.poll(async () => (grand = await derivedOf(child)), { timeout: 30_000 }).toBeGreaterThan(0);
  await settledWith(grand, 1);
  await settledWith(child, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  await backend.say(parent, "D4-WAIT");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 30_000 }).toBe("suspended");

  // ★ 侧栏卡平铺叶子：子会话答完了不占行，孙会话的命令占一行、带所属会话名。
  const card = page.getByRole("region", { name: "后台任务" });
  if (!await card.isVisible()) await page.getByRole("button", { name: /^会话侧栏/ }).first().click();
  const leaf = card.locator(`[data-kind="command"][data-session-id="${grand}"]`);
  await expect(leaf).toBeVisible({ timeout: 30_000 });
  await expect(leaf).toContainText("D4孙");
  await expect(card.locator(`[data-kind="session"][data-session-id="${child}"]`)).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("d6-card-leaf.png") });

  // ★ 单停：回执让空闲的孙会话开 Run 交最终汇报，子会话收下后交最终汇报，父会话被叫醒。
  const cancelled = page.waitForResponse((response) => response.url().includes(`/sessions/${grand}/tool-calls/`) && response.url().endsWith("/cancel"));
  await leaf.getByRole("button", { name: "停止" }).click();
  expect((await cancelled).ok()).toBe(true);
  await settledWith(grand, 2);
  await settledWith(child, 2);
  await settledWith(parent, 2);
  const runs = await backend.runs(parent);
  expect(runs[1].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
  await expect(leaf).toHaveCount(0);
});

test("R3：子会话不理提醒交了中间汇报，父会话在等它；用户停掉孙会话，子会话开 Run 收尾、最终汇报叫醒父会话", async () => {
  r3Grand = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "R3-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  let grand = 0;
  await expect.poll(async () => (grand = await derivedOf(child)), { timeout: 30_000 }).toBeGreaterThan(0);
  await settledWith(child, 1);
  // 提醒过一次，不理会、再停下就照常完成，不来回拉扯。
  expect(backend.requestsWith("R3-CHILD-TASK").filter(remindedNow)).toHaveLength(1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);

  await backend.say(parent, "R3-WAIT");
  await expect.poll(async () => (await backend.runs(parent)).at(-1)?.status, { timeout: 30_000 }).toBe("suspended");

  await backend.api.post(`/sessions/${grand}/cancel`);
  r3Grand.open();
  // ★ 子会话空闲，下级被停止的通知让它开 Run 收尾。
  await settledWith(child, 2);
  expect((await backend.runs(child)).at(-1)!.opened_by).toBe("continuation");
  // ★ 最终汇报叫醒挂起的父会话，同一个 Run 走完：用户说「等」只开了一个 Run，中间汇报随它并入。
  await settledWith(parent, 2);
  const parentRuns = await backend.runs(parent);
  expect(parentRuns).toHaveLength(2);
  expect(parentRuns[1].opened_by).toBe("user");
  expect(parentRuns[1].changes.some((c) => c.previous_status === "suspended" && c.status === "running")).toBe(true);
  const seen = backend.requestsWith("R3 子：孙会话被停了").at(-1)!.messages.map(messageText).join("\n");
  expect(seen).toContain('report="final"');
  expect(backend.queue(parent)).toEqual([]);
});

test("B6：汇报到达时父会话还在运行：并进当前回复，排队投影不留残余", async ({ page }) => {
  b6Child = gate();
  b6Parent = gate();
  const parent = await backend.unstartedSession();
  await backend.route(page);
  await page.goto(`/sessions/${parent}`);
  await backend.say(parent, "B6-START");
  await expect.poll(() => backend.requestsWith("B6-START").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  b6Child.open();
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  b6Parent.open();
  await settledWith(parent, 1);
  expect(await backend.runs(parent)).toHaveLength(1);
  expect(backend.queue(parent)).toEqual([]);
  await expect(page.getByText("B6：途中读到汇报。")).toBeVisible({ timeout: 30_000 });
  await expect(page.locator('[data-role="agent-message"][data-waiting]')).toHaveCount(0);
});

test("B7：用户停止运行中的委派子会话，孙会话与它的后台命令一并收回；父会话只收到一条停止通知", async () => {
  b7Child = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "B7-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  let grand = 0;
  await expect.poll(async () => (grand = await derivedOf(child)), { timeout: 30_000 }).toBeGreaterThan(0);
  await settledWith(grand, 1);
  await expect.poll(async () => (await backend.runs(child)).at(-1)?.status).toBe("running");

  await backend.api.post(`/sessions/${child}/cancel`);
  b7Child.open();
  await expect.poll(async () => (await backend.runs(child)).at(-1)?.end_reason, { timeout: 30_000 }).toBe("user_cancelled");
  const grandRuns = (await backend.runs(grand)).length;
  touch("gate-b7");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  // ★ 孙会话被收回：后台结论不再送达，也不再开 Run；子会话不汇报。
  expect(await backend.runs(grand)).toHaveLength(grandRuns);
  expect(backend.queue(grand)).toEqual([]);
  // ★ 孙会话被收回之前交上来的中间汇报随收回截止一并作废，子会话队列是空的（计划 5.4）。
  expect(backend.queue(child)).toEqual([]);
  const notices = backend.queue(parent).filter((m) => m.kind === "notice");
  expect(notices).toHaveLength(1);
  expect(JSON.stringify(notices[0].payload)).toContain("along with the background commands");
  expect(await backend.runs(parent)).toHaveLength(1);
});

test("C3：子会话答复时孙会话已空闲、曾孙会话还在跑——逐层判定，汇报仍是中间结果", async () => {
  c3ChildAnswer = gate();
  c3GreatGrand = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "C3-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent)), { timeout: 30_000 }).toBeGreaterThan(0);
  let grand = 0;
  await expect.poll(async () => (grand = await derivedOf(child)), { timeout: 30_000 }).toBeGreaterThan(0);
  await settledWith(grand, 1);
  let greatGrand = 0;
  await expect.poll(async () => (greatGrand = await derivedOf(grand)), { timeout: 30_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await backend.runs(greatGrand)).at(-1)?.status).toBe("running");

  c3ChildAnswer.open();
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  const report = backend.queue(parent)[0].payload as { source: { report: { intermediate: boolean } } };
  // ★ 孙会话空闲但它的下级还在跑：逐层判定为中间结果，不拉起父会话。
  expect(report.source.report.intermediate).toBe(true);
  expect(await backend.runs(parent)).toHaveLength(1);

  c3GreatGrand.open();
  await settledWith(parent, 2);
  expect((await backend.runs(parent))[1].opened_by).toBe("agent");
  expect(backend.queue(parent)).toEqual([]);
});

test("C5：中间汇报扣着时，委派子会话不能单独删除；删除父会话连同它一起删掉", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "C5-START");
  await settledWith(parent, 1);
  await expect.poll(() => backend.queue(parent).map((m) => m.kind), { timeout: 30_000 }).toEqual(["agent_message"]);
  const child = await derivedOf(parent);
  // ★ 单独删被拒：父会话不被拉起，扣着的汇报原样留到用户开口。
  const refused = await backend.api.delete(`/sessions/${child}`);
  expect(refused.status()).toBe(409);
  expect((await refused.json()).detail.code).toBe("SESSION_NOT_DELETABLE");
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(await backend.runs(parent)).toHaveLength(1);
  expect(backend.queue(parent).filter((m) => m.kind === "agent_message")).toHaveLength(1);
  // ★ 删除父会话：子会话随它删除（它的后台命令一并撤销）。
  const deleted = await backend.api.delete(`/sessions/${parent}`);
  expect(deleted.ok(), await deleted.text()).toBe(true);
  expect((await backend.api.get(`/sessions/${child}`)).status()).toBe(404);
  touch("gate-c5");
});

test("D2：子会话和下游都停了，session_stop 说没什么可停，什么也不做", async () => {
  const parent = await backend.unstartedSession();
  await backend.say(parent, "D2-START");
  await settledWith(parent, 2);
  await backend.say(parent, "D2-STOP");
  await settledWith(parent, 3);
  const last = backend.requestsWith("D2-STOP").at(-1)!;
  expect(JSON.stringify(last.messages)).toContain("nothing to stop");
});

test("D3：子会话被收回（parent_cancelled）后额度为 0，但派生方是主人，session_send 照样开出 Run", async () => {
  d3Child = gate();
  const parent = await backend.unstartedSession();
  await backend.say(parent, "D3-START");
  await settledWith(parent, 1);
  let child = 0;
  await expect.poll(async () => (child = await derivedOf(parent))).toBeGreaterThan(0);
  await expect.poll(async () => (await backend.runs(child)).at(-1)?.status).toBe("running");
  await backend.say(parent, "D3-STOP");
  await expect.poll(() => backend.requestsWith("D3-STOP").length, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
  d3Child.open();
  await expect.poll(async () => (await backend.runs(child)).at(-1)?.end_reason, { timeout: 30_000 }).toBe("parent_cancelled");
  await settledWith(parent, 2);

  await backend.say(parent, "D3-SEND");
  await settledWith(child, 2);
  const childRuns = await backend.runs(child);
  expect(childRuns.at(-1)!.opened_by).toBe("deriver");
  expect(childRuns.at(-1)!.status).toBe("completed");
});
