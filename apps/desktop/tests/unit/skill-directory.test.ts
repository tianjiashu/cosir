import { describe, expect, it } from "vitest";

import { scopedRootLabel } from "@/lib/skills/skill-directory";

describe("skill directory labels", () => {
  it("names a root with its scope where pages are mixed (import conflicts)", () => {
    expect(scopedRootLabel("workspace", "shared")).toBe("本工作区 · 共享");
    expect(scopedRootLabel("system", "cosir")).toBe("系统级 · cosir 专属");
  });

});
