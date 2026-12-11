import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { WIDGET_RESOURCE_ORIGINS, WIDGET_WIDTH } from "@/electron/shared/widget";
import { GUIDANCE_ORIGINS, GUIDANCE_WIDTH, renderWidgetSkill, skillDirectory } from "../../scripts/export-widget-guidance.mjs";

describe("卡片设计规范（内置 Skill cosir-widgets）", () => {
  // 目的：给模型的规范与卡片运行时同一版本；潜在缺陷：升级包或改脚本后忘了导出，模型照着旧规范写。
  it("导出的文件是最新的", () => {
    for (const [file, text] of Object.entries(renderWidgetSkill())) {
      expect(fs.readFileSync(path.join(skillDirectory, file), "utf8"), `${file} 已过期：在 apps/desktop 下运行 node scripts/export-widget-guidance.mjs`).toBe(text);
    }
  });

  // 潜在缺陷：规范说能从某处加载，框的安全策略却不放行；或按别的宽度设计，一画出来就被裁。
  it("写给模型的宽度与公共库和实际生效的一致", () => {
    expect(GUIDANCE_WIDTH).toBe(WIDGET_WIDTH);
    expect(GUIDANCE_ORIGINS).toEqual([...WIDGET_RESOURCE_ORIGINS]);
  });

  // 一次加载要放得下（`skill` 工具的正文上限 20000 字符），否则模型只看到前半。
  it("SKILL.md 一次能读全", () => {
    expect(renderWidgetSkill()["SKILL.md"].length).toBeLessThan(19_000);
  });
});
