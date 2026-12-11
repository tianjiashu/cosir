import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));

import { AddToConversationProvider, useAddToConversation, type AddToConversation } from "@/components/add-to-conversation/add-to-conversation";

/** 在给定的前台会话与工作区下取出通道。 */
function channel(target: string | null, workspaceId: number | null): AddToConversation {
  let captured: AddToConversation | null = null;
  function Probe() {
    captured = useAddToConversation();
    return null;
  }
  renderToStaticMarkup(
    <AddToConversationProvider target={target} workspaceId={workspaceId} workspaceRoot="/repo" workspaceName="repo">
      <Probe />
    </AddToConversationProvider>,
  );
  return captured!;
}

// 目的：入口据此决定出不出现；潜在缺陷：工作区还在加载时把对话摘录、图片也挡住，或让别的工作区的文件加进来。
describe("AddToConversation.canAdd", () => {
  it("没有前台会话时什么都加不了", () => {
    const sink = channel(null, 7);
    expect([sink.canAdd(null), sink.canAdd(7)]).toEqual([false, false]);
  });

  it("不绑工作区的东西（对话摘录、图片、本机文件）任何前台会话都能加，工作区还在加载也能加", () => {
    expect(channel("session:1", 7).canAdd(null)).toBe(true);
    expect(channel("session:1", null).canAdd(null)).toBe(true);
  });

  it("工作区文件只能加进同一工作区的会话；归属还在加载时不能加", () => {
    expect(channel("session:1", 7).canAdd(7)).toBe(true);
    expect(channel("session:1", 7).canAdd(8)).toBe(false);
    expect(channel("session:1", null).canAdd(8)).toBe(false);
  });
});
