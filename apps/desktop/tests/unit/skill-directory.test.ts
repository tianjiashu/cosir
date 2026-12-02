import { describe, expect, it } from "vitest";

import { effectiveRootLabels, scopedRootLabel } from "@/lib/skills/skill-directory";
import { skillEntry, skillGroup } from "./skill-catalog-fixtures";

describe("skill directory labels", () => {
  it("names a root with its scope where pages are mixed (import conflicts)", () => {
    expect(scopedRootLabel("workspace", "shared")).toBe("本工作区 · 共享");
    expect(scopedRootLabel("system", "cosir")).toBe("系统级 · cosir 专属");
  });

  // 配置页只列本层：被覆盖的行说明被本层哪个目录覆盖，称呼只要身份。
  it("points each name at the root holding its effective entry", () => {
    const labels = effectiveRootLabels([
      skillGroup([skillEntry("review", { standing: "effective" })], { scope: "workspace", kind: "cosir" }),
      skillGroup([skillEntry("review", { standing: "shadowed" }), skillEntry("lint", { standing: "effective" })], { scope: "workspace", kind: "shared" }),
    ]);

    expect([...labels]).toEqual([["review", "cosir 专属"], ["lint", "共享"]]);
  });
});
