import { describe, expect, it } from "vitest";

import { isReasoningEffort, reasoningEffortOptions, settleReasoningEffort } from "@/lib/model/reasoning-effort";

describe("reasoningEffortOptions", () => {
  it("选项只来自模型的档位，两到五个，带中文标签", () => {
    expect(reasoningEffortOptions(["low", "high"])).toEqual([{ id: "low", name: "低" }, { id: "high", name: "高" }]);
    expect(reasoningEffortOptions(["low", "medium", "high", "xhigh", "max"]).map((option) => option.name))
      .toEqual(["低", "中", "高", "超高", "最高"]);
    expect(reasoningEffortOptions([])).toEqual([]);
  });
});

describe("settleReasoningEffort", () => {
  it("原强度在档位里就保留", () => {
    expect(settleReasoningEffort(["low", "high", "max"], "low")).toBe("low");
    expect(settleReasoningEffort(["medium", "xhigh"], "xhigh")).toBe("xhigh");
  });

  it("不在档位里（含没有偏好）回到 high", () => {
    expect(settleReasoningEffort(["low", "high", "max"], "medium")).toBe("high");
    expect(settleReasoningEffort(["low", "high", "max"], null)).toBe("high");
  });

  it("没有 high 时取离 high 最近的一档；距离相同取较低的一档", () => {
    expect(settleReasoningEffort(["low", "medium"], "max")).toBe("medium");
    expect(settleReasoningEffort(["medium", "xhigh"], null)).toBe("medium");
    expect(settleReasoningEffort(["low", "xhigh", "max"], "medium")).toBe("xhigh");
    expect(settleReasoningEffort(["low", "max"], null)).toBe("low");
    expect(settleReasoningEffort(["max"], "low")).toBe("max");
  });

  it("档位为空时为 null", () => {
    expect(settleReasoningEffort([], "high")).toBeNull();
    expect(settleReasoningEffort([], null)).toBeNull();
  });
});

describe("isReasoningEffort", () => {
  it("只认五档", () => {
    expect(["low", "medium", "high", "xhigh", "max"].every(isReasoningEffort)).toBe(true);
    expect([null, "", "none", "extreme", 3].some(isReasoningEffort)).toBe(false);
  });
});
