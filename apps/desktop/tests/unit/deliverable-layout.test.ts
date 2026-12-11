import { describe, expect, it } from "vitest";

import type { TransportToolCallPart } from "@/lib/assistant/contract";
import { CAPSULES_PER_ROW, deliverableGroups, deliverableRows, deliverablesBatch, TILES_PER_ROW } from "@/lib/assistant/turn/deliverable-layout";
import { deliveredDirectory, deliveredFile, deliveredUrl, toolCallPart } from "./transport-fixtures";

const present = (id: string, deliverables?: TransportToolCallPart["deliverables"], status: TransportToolCallPart["status"] = "completed") =>
  toolCallPart(id, "present_deliverables", { status, ...(deliverables ? { deliverables } : {}) });

const batch = (part: TransportToolCallPart, keys = (part.deliverables ?? []).map((item) => item.key)) => deliverablesBatch(0, part, keys);
const one = (items: TransportToolCallPart["deliverables"]) => batch(present("p", items));

describe("deliverablesBatch", () => {
  // 目的：同一成果重交时只留最后一次由后端判定，这里照做；潜在缺陷：前端又去一遍重，或把后端去掉的画回来。
  it("只画后端留在这张卡里的成果", () => {
    const a = deliveredFile("a.md"), b = deliveredDirectory("dist"), url = deliveredUrl("http://localhost:5173/");
    const card = batch(present("p1", [a, b, url]), [b.key, url.key]);
    expect(card.items).toEqual([{ deliverable: b, toolCallId: "p1" }, { deliverable: url, toolCallId: "p1" }]);
  });

  // 潜在缺陷：说明读错地方（参数里的原文），或别的展示数据被当成说明。
  it("说明只取交付卡展示数据的 note", () => {
    const noted = { ...present("p", [deliveredFile("a.md")]), displayData: { kind: "deliverables", note: "报告与原始数据" } };
    expect(batch(noted).note).toBe("报告与原始数据");
    expect(batch({ ...noted, displayData: { kind: "deliverables", note: null } }).note).toBeNull();
    expect(batch({ ...noted, displayData: { kind: "next-step", note: "x" } }).note).toBeNull();
  });

  it("胶囊按每行固定枚数估算行数", () => {
    const items = Array.from({ length: CAPSULES_PER_ROW + 1 }, (_, i) => deliveredFile(`f${i}.md`));
    expect(deliverableRows(one(items))).toEqual({ tileRows: 0, cardHeight: 0, capsuleRows: 2 });
  });

  // 潜在缺陷：工作区外的图片被当成胶囊（与工作区内分两套排版）；只有一张图时仍是小方块。
  it("位图与 SVG 是方块、其余胶囊，工作区内外一样；只有一张有宽高的图时是单张大图卡", () => {
    const image = deliveredFile("a.png", { kind: "image", width: 800, height: 400 });
    const svg = deliveredFile("b.svg", { kind: "svg" });
    const outside = deliveredFile(null, { absolutePath: "/x/c.png", kind: "image" });
    const doc = deliveredFile("d.md");
    const groups = deliverableGroups(one([doc, image, outside]));
    expect(groups.card).toBeNull();
    expect(groups.tiles.map((entry) => entry.deliverable)).toEqual([image, outside]);
    expect(groups.capsules.map((entry) => entry.deliverable)).toEqual([doc]);
    const outsideWide = deliveredFile(null, { absolutePath: "/x/wide.png", kind: "image", width: 800, height: 400 });
    expect(deliverableGroups(one([doc, outsideWide])).card).toEqual({ entry: { deliverable: outsideWide, toolCallId: "p" }, size: { width: 360, height: 180 } });
    const two = one([image, svg, doc]);
    expect(deliverableGroups(two).card).toBeNull();
    expect(deliverableRows(two)).toEqual({ tileRows: 1, cardHeight: 0, capsuleRows: 1 });
    const many = Array.from({ length: TILES_PER_ROW + 1 }, (_, i) => deliveredFile(`i${i}.png`, { kind: "image" }));
    expect(deliverableRows(one(many)).tileRows).toBe(2);
  });

  // 潜在缺陷：成卡条件分在布局与渲染两层——估高按大图卡、渲染却是方块（SVG），或首帧方块、读到宽高后换成卡片（高度跳）。
  it("是否成卡只看记录：没有宽高（SVG、读不出的位图）与装进去比方块还窄的竖长图都是方块", () => {
    const single = (deliverable: ReturnType<typeof deliveredFile>) => deliverableGroups(one([deliverable]));
    for (const deliverable of [
      deliveredFile("a.svg", { kind: "svg" }),
      deliveredFile("b.png", { kind: "image" }),
      deliveredFile("long.png", { kind: "image", width: 300, height: 1200 }),
    ]) {
      expect(single(deliverable).card).toBeNull();
      expect(single(deliverable).tiles.map((entry) => entry.deliverable)).toEqual([deliverable]);
    }
    // 小图不放大。
    expect(single(deliveredFile("icon.png", { kind: "image", width: 200, height: 100 })).card?.size).toEqual({ width: 200, height: 100 });
  });
});
