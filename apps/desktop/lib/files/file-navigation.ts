import { dockViewOf, useDockStore } from "@/lib/dock/dock-store";
import { useFileBrowserStore } from "./file-browser-store";

/**
 * 打开前的异步 info 请求只拥有本次导航意图。新的链接、用户切换文件 / 搜索，或发起会话的右侧面板换了样子
 * （收起、切到别的标签）都使它过期；读取可以完成，但不得再抢焦点、弹提示或打开旧标签。调用方 finally 释放订阅。
 */
export function beginFileNavigation(sessionId: number) {
  const id = useFileBrowserStore.getState().beginNavigation();
  let cancelled = false;
  const stopDock = useDockStore.subscribe((state, previous) => {
    if (dockViewOf(state, sessionId) !== dockViewOf(previous, sessionId)) cancelled = true;
  });
  return {
    isCurrent: () => !cancelled && id === useFileBrowserStore.getState().navigationId,
    release: () => { stopDock(); },
  };
}
