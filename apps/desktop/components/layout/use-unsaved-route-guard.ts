import { useEffect, useRef } from "react";
import { useBlocker } from "react-router-dom";
import { confirmDiscardUnsaved, hasUnsavedChanges } from "@/lib/unsaved-changes";

/**
 * 离开路由前确认丢弃配置页里的未保存修改；同时覆盖侧栏、命令面板与浏览器前进/后退。
 * 配置提议的审阅草稿按会话保存在 `proposal-draft-store`，切换路由不会丢弃它们，因此不在这里守卫。
 */
export function useUnsavedRouteGuard() {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => (
    currentLocation.pathname !== nextLocation.pathname && hasUnsavedChanges()
  ));
  const handled = useRef(false);
  useEffect(() => {
    if (blocker.state !== "blocked") {
      handled.current = false;
      return;
    }
    if (handled.current) return;
    handled.current = true;
    void (async () => {
      if (!(await confirmDiscardUnsaved())) {
        blocker.reset();
        return;
      }
      blocker.proceed();
    })();
  }, [blocker]);
}
