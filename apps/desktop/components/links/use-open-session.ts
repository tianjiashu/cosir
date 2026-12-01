import { useCallback } from "react";
import { useNavigate } from "react-router-dom";

import { getSession } from "@/lib/api/sessions";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { useDockStore } from "@/lib/layout/dock-store";
import { useWorkbenchActions } from "@/lib/workbench/workbench-context";

/** 侧栏里的对话 Session；其余（委派子 Agent）只能在工作台「后台任务」标签的子会话视图里读。 */
const SIDEBAR_SESSION_TYPES = new Set(["user", "user_fork"]);

/**
 * 打开另一个 Session：侧栏会话按路由跳转，子 Agent 在聚焦会话的看板标签里进子会话视图（任意委派会话都能看，
 * 返回回到列表）。Agent 消息的发送方、`session_send` 卡片的对方、终端批准的来源都经这里。
 *
 * 对方是哪种 Session 在点击时向后端读一次，不随快照下发：快照只带 Session id 与显示名，会话类型留在它
 * 唯一的事实源里。
 */
export function useOpenSession() {
  const navigate = useNavigate();
  const workbench = useWorkbenchActions();
  return useCallback(async (sessionId: number, name: string) => {
    try {
      const session = await getSession(sessionId);
      if (SIDEBAR_SESSION_TYPES.has(session.session_type)) {
        // 要看的是那段对话：停靠面板铺满时主区是隐藏的，先还原。
        useDockStore.getState().setMaximized(false);
        navigate(`/sessions/${sessionId}`);
      } else if (workbench?.openBackgroundTasks) {
        workbench.openBackgroundTasks({ focus: { sessionId, title: name } });
      } else {
        // 工作台还没绑定工作区或聚焦会话（归属加载中）：说明，不静默无效。
        void frontendLog("WARNING", "session_open_unavailable", "工作台尚未就绪，无法打开子 Agent", { data: { sessionId } });
        notify.error("工作台尚未就绪，请稍后再试");
      }
    } catch (error) {
      void frontendLog("WARNING", "session_open_failed", "打开另一个 Session 失败", { data: { sessionId }, error });
      notify.error("无法打开会话", { error, fallback: "会话可能已被删除" });
    }
  }, [navigate, workbench]);
}
