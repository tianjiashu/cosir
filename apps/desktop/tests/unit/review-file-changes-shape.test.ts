import { describe, expect, it } from "vitest";

// 取证：审查临时文件，结束后删除。
import { readFileChanges } from "@/lib/assistant/tools/file-changes";

describe("file-changes 展示载荷解释边界（审查取证）", () => {
  it("旧形状（只有 path，没有 absolutePath）的条目被丢弃", () => {
    const oldChanges = [
      { path: "src/a.py", status: "modified", patch: "diff --git a/src/a.py b/src/a.py\n...",
        insertions: 3, deletions: 1 },
    ];
    expect(readFileChanges(oldChanges)).toEqual([]);
  });

  it("新形状（absolutePath）正常解析，net 缺 patch 键回填本次 patch", () => {
    const newChanges = [
      { absolutePath: "/ws/src/a.py", workspacePath: "src/a.py", path: "src/a.py",
        status: "modified", patch: "diff --git ...", insertions: 3, deletions: 1,
        net: { insertions: 3, deletions: 1 } },
    ];
    const parsed = readFileChanges(newChanges);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].net.patch).toBe("diff --git ...");
  });
});
