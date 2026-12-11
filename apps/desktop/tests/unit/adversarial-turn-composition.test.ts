import { describe, expect, it } from "vitest";

import type { TransportMessagePart, TransportReplySection } from "@/lib/assistant/contract";
import { parseTransportState } from "@/lib/assistant/transport/snapshot-validation";
import { projectTurn } from "@/lib/assistant/turn/turn-layout";
import { assistantMessage, outcome, toolCallPart, transportState } from "./transport-fixtures";

/** 清单与 parts 对不上的坏快照：前端完全照清单画，对不上时要么拒收、要么画得出来，不能让内容悄悄消失。 */

const PARTS: TransportMessagePart[] = [
  { type: "text", text: "正文", status: "completed", sourceSequence: 0 },
  toolCallPart("w", "show_widget", { status: "completed", widget: { title: "图", code: "<p>x</p>", height: 10, screenshot: null } }),
  toolCallPart("r", "read_file", { status: "completed" }),
];

/** 走生产的快照校验；清单原样交进去，不经夹具补全。 */
function accept(sections: unknown) {
  const state = transportState({ messages: [assistantMessage("assistant-turn-1", 1, PARTS, outcome("completed"))] });
  return parseTransportState({ ...state, messages: [{ ...state.messages[0], composition: { final: true, answer: [0], sections } }] });
}

describe("坏的编排清单", () => {
  it("对得上的清单照常通过（下面的拒收不是夹具本身不合法）", () => {
    const sections: TransportReplySection[] = [{ kind: "text", zone: "body", parts: [0] }, { kind: "widget", zone: "body", parts: [1] }, { kind: "calls", zone: "process", parts: [2], start: 2 }];
    const { composition } = accept(sections).messages[0];
    expect(projectTurn({ message: { parts: PARTS, composition } }).blocks.map((block) => block.kind)).toEqual(["narration", "widget", "activity"]);
  });

  it.each([
    ["下标越界", [{ kind: "text", zone: "body", parts: [3] }]],
    ["没有下标", [{ kind: "text", zone: "body", parts: [] }]],
    ["没见过的区段", [{ kind: "poem", zone: "body", parts: [0] }]],
    ["整份清单为空", null],
  ])("拒收：%s", (_name, sections) => {
    expect(() => accept(sections)).toThrow(/composition/);
  });

  // 目的：`turnBlock` 以「类型对得上，快照校验守住」为前提，对不上就返回空；潜在缺陷：校验没查类型，
  // 这一段内容既不报错也不显示，用户看到的回复少了一块。
  it.each([
    ["正文区段指向工具调用", [{ kind: "text", zone: "body", parts: [1] }]],
    ["卡片区段指向正文", [{ kind: "widget", zone: "body", parts: [0] }]],
    ["卡片区段指向没有卡片的调用", [{ kind: "widget", zone: "body", parts: [2] }]],
  ])("拒收：%s", (_name, sections) => {
    expect(() => accept(sections)).toThrow(/composition/);
  });
});
