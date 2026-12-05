import { useCallback } from "react";
import { useNavigate } from "react-router-dom";

import { getSession } from "@/lib/api/sessions";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { useDockActions } from "@/lib/dock/dock-actions-context";
import { useDockStore } from "@/lib/dock/dock-store";

/** 侧栏里的对话 Session；其余（委派子 Agent）只能在停靠区「后台任务」的子会话详情里读。 */
const SIDEBAR_SESSION_TYPES = new Set(["user", "user_fork"]);

/**
 * 打开另一个 Session：侧栏会话按路由跳转，子 Agent 在聚焦会话的看板里进子会话详情（任意委派会话都能看，
 * 返回回到列表）。Agent 消息的发送方、`session_send` 卡片的对方、终端批准的来源都经这里。
 *
 * 对方是哪种 Session 在点击时向后端读一次，不随快照下发：快照只带 Session id 与显示名，会话类型留在它
 * 唯一的事实源里。
 */
export function useOpenSession() {
  const navigate = useNavigate();
  const dock = useDockActions();
  return useCallback(async (sessionId: number, name: string) => {
    try {
      const session = await getSession(sessionId);
      if (SIDEBAR_SESSION_TYPES.has(session.session_type)) {
        // 要看的是那段对话：停靠面板铺满时主区是隐藏的，先还原。
        useDockStore.getState().setMaximized(false);
        navigate(`/sessions/${sessionId}`);
      } else if (dock) {
        dock.openBackgroundTasks({ focus: { sessionId, title: name } });
      } else {
        // 没有聚焦会话就没有看板可进：说明，不静默无效。
        void frontendLog("WARNING", "session_open_unavailable", "没有聚焦会话，无法打开子 Agent", { data: { sessionId } });
        notify.error("先打开一个会话，再查看子 Agent");
      }
    } catch (error) {
      void frontendLog("WARNING", "session_open_failed", "打开另一个 Session 失败", { data: { sessionId }, error });
      notify.error("无法打开会话", { error, fallback: "会话可能已被删除" });
    }
  }, [navigate, dock]);
}
