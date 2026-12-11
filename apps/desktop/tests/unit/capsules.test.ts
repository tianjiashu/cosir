import { describe, expect, it } from "vitest";
import { QUOTE_TEXT_MAX, QUOTE_TOTAL_MAX } from "@/electron/shared/quote-limits";

import fixture from "@/lib/assistant/capsules/contract/capsule-grammar-cases.json";
import {
  capsuleTextToPlainText,
  parseCapsules,
  serializeCapsule,
  type CapsuleSegment,
} from "@/lib/assistant/capsules";

const canonicalOf = (segments: CapsuleSegment[]) =>
  segments
    .map((segment) =>
      segment.type === "text" ? segment.text : serializeCapsule(segment.capsule),
    )
    .join("");

describe("胶囊文本语法", () => {
  for (const item of fixture.cases) {
    it(item.name, () => {
      const segments = parseCapsules(item.text);
      expect(segments).toEqual(item.segments);
      expect(capsuleTextToPlainText(item.text)).toBe(item.plain);
      expect(canonicalOf(segments)).toBe(item.canonical);
      // 规范写法再解析一次仍是同一组片段（往返稳定）。
      expect(parseCapsules(item.canonical)).toEqual(item.segments);
    });
  }

  for (const text of fixture.notCapsules) {
    it(`语法不合法保持普通文本：${text}`, () => {
      expect(parseCapsules(text)).toEqual([{ type: "text", text }]);
      expect(capsuleTextToPlainText(text)).toBe(text);
    });
  }

  it("摘录上限与后端同值", () => {
    expect({ quoteTextMax: QUOTE_TEXT_MAX, quoteTotalMax: QUOTE_TOTAL_MAX }).toEqual(fixture.limits);
  });
});
