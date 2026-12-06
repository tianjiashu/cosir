import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

// 取证：审查临时文件，结束后删除。
// 捕获 FollowAfterSend 传给 useAuiState 的真实选择器（SendFollowScroller.sentMessageId），
// 对「新会话第一条消息发出后、完整线程带 pending 消息挂载」那一刻的状态断言。
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn().mockResolvedValue(undefined) }));

const selectors: unknown[] = [];
vi.mock("@assistant-ui/react", () => ({
  useAui: () => ({}),
  useAuiState: (selector: unknown) => {
    selectors.push(selector);
    return null;
  },
  useThreadViewport: () => null,
}));

import { FollowAfterSend } from "@/components/conversation/thread/follow-after-send";

/** 新会话发出第一条消息后的线程状态：只有一条乐观用户消息（pending，提交中）。 */
const firstSendState = {
  thread: {
    messages: [
      { id: "pending-c1", role: "user", metadata: { custom: { pending: true } } },
    ],
  },
};

/** 乐观消息被正式消息替换后：正式用户消息不带 pending。 */
const afterReplaceState = {
  thread: {
    messages: [
      { id: "msg-1", role: "user", metadata: { custom: {} } },
    ],
  },
};

describe("FollowAfterSend 挂载守卫（审查取证）", () => {
  it("首发时刻挂载：sentMessageId 对已存在的 pending 消息返回非 null（useRef 将以它初始化，engage 被跳过）", () => {
    renderToStaticMarkup(createElement(FollowAfterSend, { sessionId: 1 }));
    const sentSelector = selectors[0]; // SSR 下组件只经一次 useAuiState：SendFollowScroller.sentMessageId
    expect(typeof sentSelector).toBe("function");
    expect((sentSelector as (s: unknown) => unknown)(firstSendState)).toBe("pending-c1");
  });

  it("正式消息替换后：选择器回到 null（sentId 变 null，engage 同样不会发生）", () => {
    renderToStaticMarkup(createElement(FollowAfterSend, { sessionId: 1 }));
    const sentSelector = selectors[0] as (s: unknown) => unknown;
    expect(sentSelector(afterReplaceState)).toBeNull();
  });
});
