import { useCallback, useRef } from "react";

import { countRunning, useBoardItems } from "@/lib/background-tasks/board-items";
import { contextOccupancy } from "@/lib/context-usage/context-occupancy";
import { useSessionContextUsage } from "@/lib/context-usage/context-usage-store";
import { frontendLog } from "@/lib/logging/frontend-log";
import { useAppHotkey } from "@/lib/keyboard/shortcuts";
import { selectConversationAsideVisible, useConversationAsideStore } from "@/lib/conversation-aside/conversation-aside-store";


/**
 * 会话侧栏在 AppLayout 里的接线：页头按钮、快捷键与侧栏本身共用这一份开关。
 *
 * - 开关不随 Session 切换：宽屏是全局偏好（默认显示），窄屏浮层只响应用户操作（见 `useConversationAsideStore`）；
 *   `sessionId` 为 null（不在对话页）时快捷键停用，侧栏与按钮由调用方不渲染。
 * - 摆放不在这里：侧栏叠在对话视口上，按视口宽度自己决定（见 `ConversationAsidePanel`）。
 * - `close` 用于侧栏内部的关闭（浮层 Esc、崩溃兜底的离开按钮）：焦点原本在即将卸载的侧栏里，
 *   不交还就会落到 body，所以关闭后把焦点交给挂了 `buttonRef` 的页头按钮。
 * - `runningCount` 是页头角标：当前 Session 运行中的后台工作数（后台命令与子 Agent）；有新条目时不自动打开侧栏。
 * - `contextCritical`：上下文接近装不下（装不下时运行会失败），而侧栏没显示着：页头角标提醒。侧栏显示时卡片自己标色，不重复提醒。
 * - `available`：页面上有侧栏可开关（对话已经开始，见 `ConversationAsidePanel`）；没有时页头按钮不出现、快捷键停用。
 *   开关偏好不受影响：用户收起过就一直收起，只亮页头角标。
 */
export function useConversationAside(sessionId: number | null) {
  const visible = useConversationAsideStore(selectConversationAsideVisible);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const runningCount = countRunning(useBoardItems(sessionId));
  const available = useConversationAsideStore((state) => state.placement !== null);
  const context = useSessionContextUsage(sessionId);
  const contextCritical = !visible && context !== null && contextOccupancy(context).level === "critical";

  const setVisible = useCallback((next: boolean) => {
    useConversationAsideStore.getState().setVisible(next);
    void frontendLog("INFO", "conversation_aside_toggled", next ? "会话侧栏已打开" : "会话侧栏已收起", { data: { sessionId, open: next } });
  }, [sessionId]);
  const toggle = useCallback(() => setVisible(!visible), [visible, setVisible]);
  const close = useCallback(() => {
    setVisible(false);
    buttonRef.current?.focus();
  }, [setVisible]);
  useAppHotkey("toggleConversationAside", toggle, { enabled: sessionId !== null && available });

  return { visible, runningCount, contextCritical, available, buttonRef, toggle, close };
}
