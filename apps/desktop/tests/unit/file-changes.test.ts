import { describe, expect, it } from "vitest";
import { readFileChanges } from "@/lib/assistant/tools/file-changes";
import { aggregateChanges } from "@/lib/assistant/turn/turn-layout";
import { toolCallPart } from "./transport-fixtures";

describe("shared file operation projection", () => {
  it("preserves original operation identity and shares records across detail and aggregate", () => {
    const changes = [null, { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified" }, { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "added", patch: "patch", insertions: 2 }];
    const records = readFileChanges(changes);
    const card = aggregateChanges([{ index: 3, part: toolCallPart("call", "apply_patch", { displayData: { kind: "file-changes", changes } }) }]);
    expect(records.map(change => change.index)).toEqual([1, 2]);
    expect(card.files).toHaveLength(1);
    expect(card.files[0].operations.map(op => op.change.status)).toEqual(["modified", "added"]);
    expect(card.files[0].operations[1].change).toBe(records[1]);
    expect(readFileChanges(changes)).toBe(records);
    const replacement = [...changes];
    replacement[2] = { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "added", patch: "new patch", insertions: 3 };
    expect(readFileChanges(replacement)[1].patch).toBe("new patch");
  });

  it("normalizes malformed display data once without collapsing repeated paths", () => {
    expect(readFileChanges({})).toEqual([]);
    const records = readFileChanges([false, {}, { absolutePath: 1 }, { workspacePath: "a", absolutePath: "/w/a", status: "unknown", insertions: -2, deletions: Infinity }, { workspacePath: "a", absolutePath: "/w/a", status: "added", insertions: 2.9 }]);
    expect(records).toMatchObject([
      { index: 3, status: "modified", insertions: 0, deletions: 0 },
      { index: 4, status: "added", insertions: 2 },
    ]);
  });

  // 目的：改动卡按文件身份归并、只收工作区里的文件；潜在缺陷：同一文件写成相对、绝对两种路径分成两行，
  // 或会话临时目录里的写入混进改动卡（调用行照常显示它）。
  it("groups by file identity and leaves files outside the workspace out of the card", () => {
    const changes = [
      { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified", insertions: 1 },
      { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified", insertions: 2 },
      { workspacePath: null, absolutePath: "/home/u/.cosir/scratch/5/overlap.py", status: "added", insertions: 48 },
    ];
    const records = readFileChanges(changes);
    expect(records.map(change => change.path)).toEqual(["a.ts", "a.ts", "/home/u/.cosir/scratch/5/overlap.py"]);
    const card = aggregateChanges([{ index: 0, part: toolCallPart("call", "write_file", { displayData: { kind: "file-changes", changes } }) }]);
    expect(card.files.map(file => [file.path, file.operations.length])).toEqual([["a.ts", 2]]);
  });
});
