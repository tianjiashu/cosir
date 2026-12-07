import { createContext, useContext } from "react";

/** 线程所属工作区：工作区级的卡片（配置提议、会话提议、MCP 登录）按它寻址。图片附件是系统级的，不经这里。 */
export const ThreadWorkspaceContext = createContext<number | undefined>(undefined);

export function useThreadWorkspaceId(): number | undefined {
  return useContext(ThreadWorkspaceContext);
}
