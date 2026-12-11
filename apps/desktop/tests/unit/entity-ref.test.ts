import { describe, expect, it } from "vitest";

import { tabNumberAtLaunch } from "@/electron/main/browser/tab-numbering";
import { BrowserTabRef, EntityRef, SessionRef, TerminalRef } from "@/lib/links/entity-ref";

// 目的：只认与后端提示词约定的写法；潜在缺陷：脚注、标题锚点被当成引用而点不动，或模型写坏的 id 让整条回复渲染失败。
describe("EntityRef.parse", () => {
  it("按类型认出会话、终端、网页标签", () => {
    const session = EntityRef.parse("#session/12");
    expect(session).toBeInstanceOf(SessionRef);
    expect((session as SessionRef).sessionId).toBe(12);
    expect(EntityRef.parse("#terminal/term_0a1b2c3d4e5f")).toEqual(new TerminalRef("term_0a1b2c3d4e5f"));
    // 后台命令的 terminal_id 就是调用 id，原样认。
    expect(EntityRef.parse("#terminal/call_00_AbC-1%3A2")).toEqual(new TerminalRef("call_00_AbC-1:2"));
    expect(EntityRef.parse("#tab/t912345")).toEqual(new BrowserTabRef("t912345"));
  });

  it.each(["#user-content-fn-1", "#session", "#sessions/12", "terminal/x", "https://a.b/#session/12", "#"])("%s 不是引用", (href) => {
    expect(EntityRef.parse(href)).toBeNull();
  });

  // 目的：id 写坏的仍按引用处理、点了有提示；潜在缺陷：退回普通锚点，点了没反应。
  it("id 写坏了也是引用，只是对不上任何会话；照抄来的 # 能认", () => {
    expect((EntityRef.parse("#session/#9") as SessionRef).sessionId).toBe(9);
    for (const href of ["#session/", "#session/abc", "#session/<9>", "#session/session_9"])
      expect((EntityRef.parse(href) as SessionRef).sessionId, href).toBeNaN();
    expect(EntityRef.parse("#terminal/%E0%A4%A")).toEqual(new TerminalRef("%E0%A4%A"));
  });
});

// 目的：宿主重启后的标签编号不与上一次的重叠；潜在缺陷：旧回复里的引用指到另一个网页。
it("后一次启动的标签编号起点大于前一次可能用到的编号", () => {
  const launch = Date.UTC(2026, 11, 11, 8, 0, 0);
  const opened = 40;
  expect(tabNumberAtLaunch(launch + 60_000)).toBeGreaterThan(tabNumberAtLaunch(launch) + opened);
  expect(`t${tabNumberAtLaunch(launch) + 1}`).toMatch(/^t\d+$/);
});
