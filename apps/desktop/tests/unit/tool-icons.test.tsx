import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ToolIcon } from "@/components/conversation/tools/tool-icons";
import { TOOL_CATALOG } from "@/lib/assistant/tools/tool-catalog";

describe("ToolIcon", () => {
  it("renders the declared write-file icon", () => {
    const html = renderToStaticMarkup(<ToolIcon name="pencil-line" aria-hidden="true" />);

    expect(html).toContain("lucide-pencil-line");
  });

  // 目的：目录里的图标名拼错时 `ToolIcon` 会静默回落到扳手，界面上看不出来；潜在缺陷：工具换图标时打错名字，
  // 图标变成扳手却没有任何失败。
  it.each(Object.entries(TOOL_CATALOG).map(([toolName, entry]) => [toolName, entry.icon]))(
    "工具目录 %s 的图标已登记",
    (_toolName, icon) => {
      const html = renderToStaticMarkup(<ToolIcon name={icon} aria-hidden="true" />);

      expect(html).not.toContain("lucide-wrench");
    },
  );

  it.each([
    ["info", "lucide-info"],
    ["send", "lucide-send"],
    ["clock", "lucide-clock"],
  ])("renders the declared child-agent %s icon", (name, className) => {
    const html = renderToStaticMarkup(<ToolIcon name={name} aria-hidden="true" />);

    expect(html).toContain(className);
    expect(html).not.toContain("lucide-wrench");
  });
});
