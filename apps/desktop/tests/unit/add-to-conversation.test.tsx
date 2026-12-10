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

// 目的：不能添加时入口置灰并说明原因；潜在缺陷：静默消失，或工作区还在加载时把对话摘录也挡住、误说成另一个工作区。
describe("AddToConversation.unavailableReason", () => {
  it("没有前台会话时说先打开一个会话，不绑工作区的东西也一样", () => {
    const sink = channel(null, 7);
    expect(sink.unavailableReason(null)).toBe("先打开一个会话");
    expect(sink.unavailableReason(7)).toBe("先打开一个会话");
    expect(sink.canAdd(null)).toBe(false);
  });

  it("不绑工作区的东西（对话摘录、图片、本机文件）任何前台会话都能加，工作区还在加载也能加", () => {
    expect(channel("session:1", 7).unavailableReason(null)).toBeNull();
    expect(channel("session:1", null).unavailableReason(null)).toBeNull();
    expect(channel("session:1", null).canAdd(null)).toBe(true);
  });

  it("工作区文件只能加进同一工作区的会话；归属在加载时说在加载，不说成另一个工作区", () => {
    expect(channel("session:1", 7).unavailableReason(7)).toBeNull();
    expect(channel("session:1", 7).unavailableReason(8)).toBe("这个文件属于另一个工作区");
    expect(channel("session:1", null).unavailableReason(8)).toBe("会话的工作区还在加载，稍后再试");
  });
});
