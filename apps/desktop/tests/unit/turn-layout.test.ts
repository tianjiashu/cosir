import { describe, expect, it } from "vitest";
import type { TransportToolCallPart } from "@/lib/assistant/contract";
import type { FixturePart } from "../support/compose-reply.mjs";
import { footerOf, layoutOf } from "../support/turn-layout";
import { aggregateChanges, blockKey, describeAgentGroup, describeCallProblems, describeVerbGroups, visibleTurnBlock, type ActivityGroup, type AgentGroup, type TurnLayout } from "@/lib/assistant/turn/turn-layout";

/** 第一个工具组的摘要：失败、取消与按动词计数只在组上汇总。 */
const firstGroupSummary = (layout: TurnLayout) => (layout.blocks.find((block) => block.kind === "activity") as ActivityGroup).summary;
import { agentMessagePart, deliveredFile, outcome, toolCallPart } from "./transport-fixtures";
const text = (value: string, body = false): FixturePart => ({ type: "text", text: value, body });
const call = (id: string, overrides: Partial<TransportToolCallPart> = {}) => toolCallPart(id, "read_file", { status: "completed", ...overrides });

describe("stable conversation projection", () => {
  it("来信切开工具组、不随过程收起；相邻的来信（中间只隔空白）收成一组，其余块都把组切开", () => {
    const parts = [call("a"), agentMessagePart("5"), call("b"), text("结论", true)];
    const layout = layoutOf(parts, "settled", outcome("completed"));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["activity", "agents", "activity", "narration"]);
    const letter = layout.blocks[1];
    expect(visibleTurnBlock(letter, false)).toBe(true);
    // 来信不是过程：只有来信和最终回复的回合没有可展开的过程。
    expect(layoutOf([agentMessagePart("5"), text("结论", true)], "settled", outcome("completed")).hasProcess).toBe(false);
    expect(layoutOf([agentMessagePart("5")], "running").intro).toBeNull();

    const grouped = layoutOf([agentMessagePart("1"), text(" \n"), agentMessagePart("2"), text("看过了"), agentMessagePart("3")], "settled", outcome("completed"));
    expect(grouped.blocks.flatMap((block) => block.kind === "agents" ? [block.messages.map(({ part }) => part.id)] : [])).toEqual([["1", "2"], ["3"]]);
  });

  it("来信组沿用上一版（槽位与 part 身份都没变），组头摘要按发送方去重并计失败", () => {
    const first = agentMessagePart("1"), second = { ...agentMessagePart("2"), source: { sessionId: 3, name: "审查", report: { status: "failed" as const, ending: "final" as const } } };
    const before = layoutOf([first, second], "running");
    const after = layoutOf([first, second, text("继续")], "running", null, before);
    expect(after.blocks[0]).toBe(before.blocks[0]);
    expect(describeAgentGroup(after.blocks[0] as AgentGroup)).toEqual({ senders: "主会话、审查", failed: 1 });
  });

  it("only the active pre-output reply has compact chrome; whitespace and reasoning stay distinct from tools", () => {
    expect(layoutOf([], "running").intro).toBe("waiting");
    expect(layoutOf([text(" \n")], "running").blocks).toEqual([]);
    expect(layoutOf([text("答")], "running").intro).toBeNull();
    expect(layoutOf([call("first")], "running").intro).toBeNull();
    expect(layoutOf([call("wait", { toolName: "wait_messages" })], "running").intro).toBeNull();
    for (const phase of ["settled", "suspended"] as const) expect(layoutOf([], phase).intro).toBeNull();
    for (const status of ["cancelled", "failed", "completed"] as const) expect(layoutOf([], "running", outcome(status)).intro).toBeNull();
  });
  it("appending a tool leaves existing prose in the same ordered slot", () => {
    const parts = [text("先读取"), call("one"), text("继续核对")];
    const before = layoutOf(parts, "running");
    const after = layoutOf([...parts, call("two", { status: "running" })], "running");
    expect(after.blocks.slice(0, 3)).toEqual(before.blocks);
    expect(after.answer.map((item) => item.part.text)).toEqual(["先读取", "继续核对"]);
    expect(after.defaultProcessOpen).toBe(true);
  });
  // 目的：Run 有结局前正文未定性，不随过程开合；潜在缺陷：运行中收起过程会把可能就是最终回复的正文一起藏起来。
  it("prose joins the process only once the Run has an outcome", () => {
    const parts = [text("先读取"), call("one"), text("回复中")];
    const running = layoutOf(parts, "running");
    expect(running.hasProcess).toBe(true);
    for (const block of running.blocks) if (block.kind === "narration") expect(visibleTurnBlock(block, false)).toBe(true);
    const cancelled = layoutOf(parts, "settled", outcome("cancelled"));
    expect(cancelled.blocks.flatMap((block) => block.kind === "narration" ? [block.inProcess] : [])).toEqual([true, true]);
    for (const block of cancelled.blocks) if (block.kind === "narration") expect(visibleTurnBlock(block, false)).toBe(false);
  });
  it("only an explicit completed outcome folds the earlier prose; empty tail never hides all text", () => {
    const parts = [text("进展"), call("one"), text("回复", true)];
    expect(layoutOf(parts, "settled").hasFinalReply).toBe(false);
    expect(layoutOf(parts, "settled", outcome("cancelled")).defaultProcessOpen).toBe(true);
    expect(layoutOf(parts, "settled", outcome("failed")).answer).toHaveLength(2);
    const complete = layoutOf(parts, "settled", outcome("completed"));
    expect(complete.hasFinalReply).toBe(true);
    expect(complete.defaultProcessOpen).toBe(false);
    expect(complete.answer.map((item) => item.part.text)).toEqual(["回复"]);
    expect(layoutOf([text("进展"), call("one")], "settled", outcome("completed")).defaultProcessOpen).toBe(true);
  });
  // 目的：等待没做成时说清是「等待」失败；潜在缺陷：只写「1 个失败」，看着像是旁边的读取失败了。
  it("wait shows only when it failed, and then names itself", () => {
    const wait = call("wait", { toolName: "wait_messages" });
    const before = layoutOf([wait, call("read")], "suspended");
    const after = layoutOf([{ ...wait, status: "failed" }, call("read")], "suspended");
    expect(before.blocks[0]).toMatchObject({ key: "interval:0", calls: [{ part: { toolCallId: "read" } }] });
    expect(after.blocks[0]).toMatchObject({ key: "interval:0" });
    expect(firstGroupSummary(after).verbs.map(({ label, count }) => ({ label, count }))).toEqual([{ label: "等待结果", count: 1 }, { label: "读取文件", count: 1 }]);
    expect(firstGroupSummary(after).failedCount).toBe(1);
    expect(layoutOf([wait], "suspended").hasProcess).toBe(false);
  });
  it("body and standalone calls delimit tool groups; a call awaiting the user stays in its own slot", () => {
    const pending = call("decision", { toolName: "ask_user", awaitingUser: true, status: "pending" });
    const parts = [call("a"), text("说明"), pending, call("b")];
    const layout = layoutOf(parts, "suspended");
    expect(layout.blocks.map((item) => item.kind)).toEqual(["activity", "narration", "standalone", "activity"]);
    expect(layout.blocks[2]).toMatchObject({ index: 2, part: pending });
  });
  // 目的：模型常在调用前吐一个换行；潜在缺陷：不可见的空白正文把连续调用切成两个工具组，计数与当前活动跟着跳。
  it("whitespace-only prose neither renders nor splits a tool interval", () => {
    const layout = layoutOf([call("a"), text("\n"), call("b")], "running");
    expect(layout.blocks.map((item) => item.kind)).toEqual(["activity"]);
    expect((layout.blocks[0] as ActivityGroup).calls.map((item) => item.index)).toEqual([0, 2]);
  });
  // 目的：组头文案按首次出现排列；潜在缺陷：按次数排序时后出现的类别次数反超，已显示的类别来回换位。
  it("group heading lists verbs by first appearance, two at most", () => {
    const write = (id: string) => call(id, { toolName: "write_file" });
    const run = (id: string) => call(id, { toolName: "execute_terminal" });
    const heading = (parts: FixturePart[]) => describeVerbGroups(firstGroupSummary(layoutOf(parts, "running")));
    expect(heading([write("w1"), write("w2"), write("w3"), run("r1"), run("r2")])).toBe("写入文件 3 次，执行命令 2 次");
    expect(heading([run("r1"), run("r2"), run("r3"), write("w1"), write("w2"), write("w3"), call("x"), call("y"), call("z")])).toBe("执行命令 3 次，写入文件 3 次 等 3 类");
  });
  // 目的：不展开也知道这段碰了什么；潜在缺陷：只写次数时用户读不出任何东西，次数多时列对象又成了噪音。
  it("names what one or two calls touched and falls back to counts", () => {
    const read = (id: string, path?: string) => call(id, { args: path ? { path } : {} });
    const run = (id: string, args: Record<string, unknown> = {}) => call(id, { toolName: "execute_terminal", args });
    const heading = (...parts: FixturePart[]) => describeVerbGroups(firstGroupSummary(layoutOf(parts, "settled")));
    expect(heading(read("a", "src/app/auth.py"))).toBe("读取文件 auth.py");
    expect(heading(read("a", "src/auth.py"), read("b", "src/db.py"))).toBe("读取文件 auth.py、db.py");
    expect(heading(read("a", "src/auth.py"), read("b", "lib/auth.py"))).toBe("读取文件 auth.py");
    expect(heading(read("a", "a.py"), read("b", "b.py"), read("c", "c.py"))).toBe("读取文件 3 次");
    // 写了意图就写意图（自带动作），没写的命令原文难读，只写动词或次数。
    expect(heading(run("r", { intent: "查看配置项", command: "cat .env" }), read("a", "auth.py"))).toBe("查看配置项，读取文件 auth.py");
    expect(heading(run("r", { command: "cat .env" }))).toBe("执行命令");
    expect(heading(run("r1", { intent: "查看配置项" }), run("r2", { command: "ls" }))).toBe("执行命令 2 次");
  });
  it("completed result warnings are counted per call, not per failed item", () => {
    const layout = layoutOf([
      call("terminal", { displayData: { kind: "terminal-result", exit_code: 1 } }),
      call("browser", { displayData: { kind: "browser-page", steps: [{ status: "skipped" }] } }),
      call("web", { displayData: { kind: "web-fetch-urls", partial: true } }),
    ], "settled");
    expect(firstGroupSummary(layout).failedCount).toBe(0);
    expect(describeCallProblems(firstGroupSummary(layout))).toBeNull();
    expect(firstGroupSummary(layout).verbs.map(({ label, count }) => ({ label, count }))).toEqual([{ label: "读取文件", count: 3 }]);
  });
  it("unknown tools remain visible and do not acquire invented result semantics", () => {
    const layout = layoutOf([call("future", { toolName: "future_tool", status: "completed", displayData: { kind: "future-result" } })], "settled");
    expect(describeVerbGroups(firstGroupSummary(layout))).toBe("future_tool");
  });
  it("keeps every file operation in order, including repeated edits of one path", () => {
    const change = (id: string, status: string, insertions: number, net?: object) => call(id, { displayData: { kind: "file-changes", changes: [{ workspacePath: "a", absolutePath: "/w/a", status, insertions, net }] } });
    const card = aggregateChanges([
      { index: 0, part: change("edit", "modified", 3) },
      { index: 1, part: change("new", "added", 12, { insertions: 9, deletions: 1 }) },
    ]);
    // 净口径：总计取每条路径最后一次操作带的净变化，不累加两次操作；状态按第一次操作定。
    expect(card.totals).toEqual({ insertions: 9, deletions: 1 });
    expect([card.files[0].status, card.files[0].net.insertions]).toEqual(["modified", 9]);
    expect(card.files[0].operations.map((op) => [op.toolCallId, op.change.status, op.change.insertions])).toEqual([["edit", "modified", 3], ["new", "added", 12]]);
  });
  it("keeps reports and required decisions available independently of process folding", () => {
    const question = call("question", { toolName: "ask_user", awaitingUser: true, status: "pending", displayData: { kind: "user-question" } });
    const draft = call("draft", { toolName: "propose_configuration", displayData: { kind: "configuration-proposal" } });
    const layout = layoutOf([question, draft, text("回复", true)], "settled", outcome("completed"));
    expect(layout.defaultProcessOpen).toBe(false);
    // 过程收起时，等你操作的调用仍在原位置常显；决定之后随过程开合。
    expect(visibleTurnBlock(layout.blocks[0], false)).toBe(true);
    expect(visibleTurnBlock({ ...layout.blocks[0], part: { ...question, awaitingUser: false } } as typeof layout.blocks[0], false)).toBe(false);
    expect(footerOf(layout, "reports")?.cards.map((item) => item.kind)).toEqual(["configuration-proposal"]);
    // 提议只在末尾成卡，不在过程里再占一行；做好就给，不等回复结束，用户这时就能处理。
    expect(layout.blocks.some((block) => block.kind === "standalone" && block.part === draft)).toBe(false);
    const running = layoutOf([draft], "running");
    expect(footerOf(running, "reports")?.cards.map((item) => item.kind)).toEqual(["configuration-proposal"]);
    expect(running.blocks).toEqual([]);
  });
});

it("reuses unchanged tool groups and file aggregation across prose versions, but refreshes changed calls", () => {
  const change = toolCallPart("write", "write_file", { status: "completed", displayData: { kind: "file-changes", changes: [{ workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified", insertions: 2 }] } });
  const first = layoutOf([change, { type: "text", text: "a" }], "running");
  const streamed = layoutOf([change, { type: "text", text: "ab" }], "running", null, first);
  expect(streamed.blocks[0]).toBe(first.blocks[0]);
  expect(firstGroupSummary(streamed)).toBe(firstGroupSummary(first));
  const failed = layoutOf([{ ...change, status: "failed" }, { type: "text", text: "ab" }], "settled", null, streamed);
  expect(failed.blocks[0]).not.toBe(first.blocks[0]);
  expect(firstGroupSummary(failed).failedCount).toBe(1);
  const updated = layoutOf([{ ...change, displayData: { kind: "file-changes", changes: [{ workspacePath: "b.ts", absolutePath: "/w/b.ts", status: "added" }] } }], "settled", null, failed);
  expect(footerOf(updated, "reports")?.cards[0]).toMatchObject({ files: [{ path: "b.ts" }] });
  // 落定后正文再变（收口），改动卡沿用同一个对象，不重新归并。
  expect(footerOf(layoutOf(updated.parts, "settled", null, updated), "reports")).toBe(footerOf(updated, "reports"));
});

describe("回复呈现工具", () => {
  const present = (id: string, paths: string[]) => call(id, { toolName: "present_deliverables", deliverables: paths.map((path) => deliveredFile(path)) });
  const files = present("files", ["a.md"]);
  const offer = (id: string, ask: string, overrides: Partial<TransportToolCallPart> = {}) =>
    call(id, { toolName: "offer_next_step", displayData: { kind: "next-step", ask, replies: ["好"], recap: "做完了。" }, ...overrides });

  // 目的：卡片就是这两个工具的呈现；潜在缺陷：静默调用又在过程里多出一行，或交付卡随过程折叠消失。
  it("交付卡是回合里的块、过程收起也常显；建议单独给出；两者都不在过程里留调用行", () => {
    const layout = layoutOf([files, offer("o1", "继续吗？"), text("做完了", true)], "settled", outcome("completed"));
    expect(layout.blocks.map((block) => block.kind)).toEqual(["deliverables", "narration"]);
    expect(visibleTurnBlock(layout.blocks[0], false)).toBe(true);
    expect(layout.footer.map((section) => section.kind)).toEqual(["next-step"]);
    expect(footerOf(layout, "next-step")?.part.toolCallId).toBe("o1");
    expect(layout.hasProcess).toBe(false);
  });

  // 目的：一次交付一张卡、放在调用的位置，运行中就出现；潜在缺陷：说明对不上那批成果、卡片要等落定才出现，或流式追加正文时卡片重建导致胶囊重挂载。
  it("每次交付一张卡、在调用的位置，运行中就在，正文流式追加时保持同一引用", () => {
    const change = call("w", { displayData: { kind: "file-changes", changes: [{ workspacePath: "a.md", absolutePath: "/w/a.md", status: "added" }] } });
    const parts = [change, present("p1", ["a.md"]), call("r", {}), present("p2", ["b.md", "a.md"]), text("a")];
    const kinds = (layout: TurnLayout) => layout.blocks.map((block) => block.kind === "deliverables" ? block.part.toolCallId : block.kind);
    const running = layoutOf(parts, "running");
    // p1 的 a.md 后来又交付了一遍，只留在 p2 里，p1 整张不出现、留在活动段里静默；交付卡像旁白一样切断活动段。
    expect(kinds(running)).toEqual(["activity", "p2", "narration"]);
    const first = layoutOf(parts, "settled", outcome("completed"), running);
    const card = first.blocks.find((block) => block.kind === "deliverables")!;
    expect(card.kind === "deliverables" && card.items.map((item) => item.deliverable.key)).toEqual(["/w/b.md", "/w/a.md"]);
    expect(footerOf(first, "reports")?.cards.map((item) => item.kind)).toEqual(["changes"]);
    const streamed = layoutOf([...parts.slice(0, -1), text("ab")], "settled", outcome("completed"), first);
    expect(streamed.blocks.find((block) => block.kind === "deliverables")).toBe(card);
  });

  // 目的：内容按 Agent 输出的顺序排；潜在缺陷：落定时把交付卡挪到答案上方，用户正在看的位置跳走。
  it("排在答案之后的交付卡落定后也留在原处", () => {
    const parts = [call("r", {}), text("完整答案", true), present("p", ["a.md"]), text("收尾", true)];
    const kinds = (layout: TurnLayout) => layout.blocks.map((block) => block.kind);
    expect(kinds(layoutOf(parts, "running"))).toEqual(["activity", "narration", "deliverables", "narration"]);
    expect(kinds(layoutOf(parts, "settled", outcome("completed")))).toEqual(["activity", "narration", "deliverables", "narration"]);
  });

  it("同一回合多次建议只认最后一次，失败的调用没有展示数据、不算", () => {
    const failed = offer("o3", "", { status: "failed", displayData: null });
    const layout = layoutOf([offer("o1", "先问"), offer("o2", "后问"), failed, text("完", true)], "settled", outcome("completed"));
    expect(footerOf(layout, "next-step")?.part.toolCallId).toBe("o2");
    // 失败的静默调用照常露出，让人看得到出了问题。
    expect(layout.blocks.filter((block) => block.kind === "activity").flatMap((block) => block.calls)).toHaveLength(1);
    expect(layoutOf([text("完", true)], "settled", outcome("completed")).footer).toEqual([]);
    // 展示数据形状不对（缺回顾）时不算建议，卡片与痕迹都不画。
    const malformed = offer("o4", "问", { displayData: { kind: "next-step", ask: "问", replies: ["好"] } });
    expect(layoutOf([malformed, text("完", true)], "settled", outcome("completed")).footer).toEqual([]);
  });

  it("建议只在落定后出现，正文收口时保持同一引用", () => {
    const part = offer("o1", "继续吗？");
    expect(layoutOf([part, text("a")], "running").footer).toEqual([]);
    const first = layoutOf([part, text("a")], "settled");
    expect(footerOf(layoutOf([part, text("ab")], "settled", null, first), "next-step")).toBe(footerOf(first, "next-step"));
  });
});

describe("活动段汇总的产出", () => {
  const SHA = (c: string) => c.repeat(64);
  const edit = (id: string, changes: { path: string; insertions: number; deletions: number }[]) => toolCallPart(id, "edit_file", {
    status: "completed", displayData: { kind: "file-changes", changes: changes.map(({ path, ...change }) => ({ ...change, workspacePath: path, absolutePath: `/w/${path}`, status: "modified", patch: null })) },
  });
  const read = (id: string, assets: string[]) => assets.map((asset, i) => toolCallPart(`${id}-${i}`, "read_file", {
    status: "completed", displayData: { kind: "image-read", path: `img/${id}-${i}.png`, asset_id: asset, width: 1, height: 1 },
  }));
  const shot = (id: string, asset: string) => toolCallPart(id, "browser_screenshot", {
    status: "completed", displayData: { kind: "browser-page", tab_id: "t1", url: "https://example.com", title: "示例", screenshot: asset },
  });
  const group = (parts: FixturePart[], previous?: TurnLayout) => {
    const layout = layoutOf(parts, "running", null, previous ?? null);
    return { layout, group: layout.blocks.find((block): block is ActivityGroup => block.kind === "activity")! };
  };

  // 目的：汇总行的「改了多少、看到了什么」与调用行同源；潜在缺陷：只数第一个文件、图片顺序乱、失败调用冒出图片。
  it("sums every file operation and lists images in the order they appeared", () => {
    const failed = toolCallPart("bad", "read_file", { status: "failed", displayData: null });
    const mcp = toolCallPart("m1", "mcp__figma__render", { status: "completed", displayData: { kind: "mcp-tool-result", server_name: "figma", tool_name: "render", scope: "system", images: [SHA("d")] } });
    const { group: g } = group([
      edit("e1", [{ path: "a.ts", insertions: 3, deletions: 1 }, { path: "b.ts", insertions: 2, deletions: 0 }]),
      ...read("r1", [SHA("a"), SHA("b")]), failed, shot("s1", SHA("c")), mcp,
      edit("e2", [{ path: "a.ts", insertions: 1, deletions: 4 }]),
    ]);
    expect(g.summary.diff).toEqual({ insertions: 6, deletions: 5 });
    expect(g.summary.images).toEqual([
      { assetId: SHA("a"), alt: "img/r1-0.png", name: "r1-0.png", path: "img/r1-0.png" }, { assetId: SHA("b"), alt: "img/r1-1.png", name: "r1-1.png", path: "img/r1-1.png" }, { assetId: SHA("c"), alt: "示例", name: "示例" },
      { assetId: SHA("d"), alt: "figma / render", name: "render 图片" },
    ]);
  });

  // 目的：运行中新的调用到达时汇总跟着累加，没变时沿用旧对象（行不重渲染）。
  it("grows with new calls and is reused while calls stay the same", () => {
    const first = [...read("r1", [SHA("a")])];
    const one = group(first);
    expect(group(first, one.layout).group).toBe(one.group);
    const two = group([...first, shot("s1", SHA("c"))], one.layout);
    expect(two.group.summary.images.map((image) => image.assetId)).toEqual([SHA("a"), SHA("c")]);
    expect(two.group.summary.diff).toEqual({ insertions: 0, deletions: 0 });
  });
});

describe("另开会话卡（start_session）", () => {
  const proposal = (id: string, overrides: Partial<TransportToolCallPart> = {}) => toolCallPart(id, "start_session", {
    status: "completed",
    displayData: { kind: "session-proposal", title: `会话 ${id}`, message: "做这件事", context: "fork", initiation: "own_initiative" },
    ...overrides,
  });

  // 目的：同一回合的提议合成一张卡、调用行静默；潜在缺陷：卡片随过程收起，或每次调用各出一张。
  it("同一回合的提议按顺序收进一张卡，调用行不进过程；失败的调用留在过程里、不成行", () => {
    const failed = proposal("bad", { status: "failed", displayData: null });
    const parts: FixturePart[] = [proposal("a"), call("r"), proposal("b"), failed, { type: "text", text: "说完了", status: "completed", body: true }];
    const layout = layoutOf(parts, "settled", outcome("completed"));
    expect(footerOf(layout, "proposals")?.entries.map((entry) => entry.part.toolCallId)).toEqual(["a", "b"]);
    const calls = layout.blocks.flatMap((block) => block.kind === "activity" ? block.calls.map((item) => item.part.toolCallId) : []);
    expect(calls).toEqual(["r", "bad"]);
  });

  // 目的：运行中就能处理提议；潜在缺陷：照搬下一步建议、只在落定后出现。
  it("运行中也有卡；canonical part 不变时沿用上一版的条目", () => {
    const parts: FixturePart[] = [proposal("a")];
    const running = layoutOf(parts, "running", null);
    expect(footerOf(running, "proposals")?.entries).toHaveLength(1);
    expect(footerOf(layoutOf(parts, "running", null, running), "proposals")).toBe(footerOf(running, "proposals"));
  });
});

describe("卡片", () => {
  const widget = (id: string, title: string, code = "<p>x</p>") => call(id, { toolName: "show_widget", widget: { title, code, height: 80, screenshot: null } });

  // 目的：改过的卡片仍是同一张；潜在缺陷：按调用认身份，改一次就卸载重挂、展开状态丢失。
  it("一直显示，改过之后还是同一个块、画最新一版", () => {
    const first = layoutOf([text("看图"), widget("w1", "流程")], "running");
    const revised = layoutOf([text("看图"), widget("w1", "流程"), widget("w2", "流程")], "running", null, first);
    const [before, after] = [first, revised].map((layout) => layout.blocks.find((block) => block.kind === "widget")!);
    expect([blockKey(before), blockKey(after)]).toEqual(["widget:流程", "widget:流程"]);
    expect(after).toMatchObject({ part: { toolCallId: "w2" } });
    expect(visibleTurnBlock(after, false)).toBe(true);
  });

  it("没变的卡片沿用上一版对象，正文流式追加时不重渲", () => {
    const parts = [widget("w1", "流程"), text("说明")];
    const first = layoutOf(parts, "running");
    expect(layoutOf([parts[0], text("说明变长")], "running", null, first).blocks[0]).toBe(first.blocks[0]);
  });
});
