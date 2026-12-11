import { describe, expect, it } from "vitest";

import { projectTurn } from "@/lib/assistant/turn/turn-layout";
import type { TransportMessage, TransportMessagePart } from "@/lib/assistant/contract";
import exported from "../support/reply-composition-cases.json";
import { composeMessage, type FixturePart } from "../support/compose-reply.mjs";
import { activity, outcome } from "./transport-fixtures";

type Case = { name: string; parts: TransportMessagePart[]; finished: boolean; settled: boolean; composition: NonNullable<TransportMessage["composition"]> };
const cases = exported.cases as unknown as Case[];

/** 样例由后端导出（`export_reply_composition_cases.py`），两端各自核对同一份。 */
describe("编排清单", () => {
  it.each(cases)("测试夹具的编排与后端一致：$name", ({ parts, finished, settled, composition }) => {
    const marked = parts.map((part, index): FixturePart => part.type === "text" && composition.final ? { ...part, body: composition.answer.includes(index) } : part);
    const message = composeMessage({ id: "assistant-turn-1", role: "assistant", parts: marked, turn: 1, inherited: false, outcome: finished ? outcome("completed") : null, origin: null, clientMessageId: null }, settled ? null : activity(1, "running"));
    expect(message.composition).toEqual(composition);
  });

  // 目的：前端照着清单画，不重排、不漏画；潜在缺陷：新加一种区段、前端没接，内容凭空消失。
  it.each(cases)("清单里的每一段都画得出来、顺序不变：$name", ({ parts, composition }) => {
    const layout = projectTurn({ message: { parts, composition } });
    const blocks = composition.sections.filter((section) => section.zone !== "footer");
    expect(layout.blocks.map((block) => block.index)).toEqual(blocks.map((section) => section.parts[0]));
    expect(layout.hasFinalReply).toBe(composition.final);
    expect(layout.answer.map((item) => item.index)).toEqual(composition.answer);
  });

  // 目的：排在哪、复制什么只听后端的；潜在缺陷：前端按工具名或结局另判一遍，后端改了规则界面却不动。
  it("清单换个排法，画面就跟着换", () => {
    const parts: TransportMessagePart[] = [
      { type: "text", text: "甲", status: "completed" },
      { type: "tool-call", toolCallId: "w", toolName: "wait_messages", status: "completed", awaitingUser: false },
      { type: "text", text: "乙", status: "completed" },
    ];
    const layout = projectTurn({
      message: { parts, composition: { final: true, answer: [0], sections: [{ kind: "text", zone: "process", parts: [2] }, { kind: "calls", zone: "process", parts: [1], start: 1 }, { kind: "text", zone: "body", parts: [0] }] } },
      outcome: outcome("cancelled"),
    });
    expect(layout.blocks.map((block) => block.index)).toEqual([2, 1, 0]);
    expect(layout.answer.map((item) => item.part.text)).toEqual(["甲"]);
  });
});
