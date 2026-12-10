import { useEffect, useRef } from "react";
import { useNavigate } from "react-router-dom";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { pageActionItem } from "@/lib/browser/page-to-conversation";
import { desktopHost } from "@/lib/desktop-host";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";

/**
 * 网页右键菜单交给对话的动作（选中文字、网页截图）送到哪：宿主经 `browser.onPageAction` 推来，带标签的显示会话
 * （`sessionId`）。只在它就是此刻可见的会话（`AddToConversation.target`）时经添加到对话的唯一通道送进输入框；
 * 否则提示用户切到那个会话再添加，并给「切换过去」——不暗中写进别的会话的草稿（用户看不见，容易插错会话）。
 *
 * 不渲染任何东西，挂在应用布局里、`AddToConversationProvider` 之内，整个窗口生命周期只订阅一次；对话通道与导航
 * 经 ref 读最新值，不随会话切换重订阅（重订阅之间推来的动作会丢）。没有桌面宿主时不订阅。
 */
export function BrowserPageActionRouting() {
  const conversation = useAddToConversation();
  const navigate = useNavigate();
  const latest = useRef({ conversation, navigate });
  latest.current = { conversation, navigate };

  useEffect(() => {
    const host = desktopHost;
    if (!host) return;
    return host.browser.onPageAction((action) => {
      const { conversation, navigate } = latest.current;
      const data = { kind: action.kind, sessionId: action.sessionId, tabId: action.tabId };
      const item = pageActionItem(action);
      if (!item) {
        void frontendLog("INFO", "browser_page_action_empty", "网页选中的文字为空，未添加", { data });
        return;
      }
      if (conversation?.target !== `session:${action.sessionId}`) {
        notify.info("切到网页所在的会话再添加", {
          description: "网页里的内容只加进它所在会话的输入框",
          action: { label: "切换过去", onClick: () => navigate(`/sessions/${action.sessionId}`) },
        });
        void frontendLog("INFO", "browser_page_action_elsewhere", "网页动作属于不可见的会话，提示用户切换", {
          data: { ...data, visible: conversation?.target ?? null },
        });
        return;
      }
      // 网页内容不绑工作区（`workspace` 为 null），任何会话的输入框都能收；输入框随会话刚卸载等情形由 `add` 的边界提示。
      void conversation.add(null, [item]);
      void frontendLog("INFO", "browser_page_action_added", "网页动作已加入输入框", { data });
    });
  }, []);
  return null;
}
