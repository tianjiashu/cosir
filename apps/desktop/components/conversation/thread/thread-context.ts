import { createContext, useContext } from "react";

/** 线程装配给内部组件（消息、脚注操作、右键菜单）的上下文：所属 Session、工作区与线程级操作。 */
export type ThreadContextValue = {
  /** 只渲染 canonical message UI，不提供写入操作。 */
  readonly?: boolean;
  sessionId: number;
  /** 看的是别的会话（子 Agent 详情）时它的名字：从这里摘录的出处写它；自己的会话不用给。 */
  sessionName?: string;
  workspaceId: number;
  workspaceRoot?: string;
  /** 正在分叉的回复 id。 */
  forkingMessageId?: string | null;
  onForkMessage?: (messageId: string) => void;
  /** 可写对话必传（由 AssistantThreadSurface 提供）；只读对话不渲染 Composer，不需要。 */
  onResumeBusiness?: () => Promise<void>;
  /** 用户已请求停止 Session 的当前活动、尚未收敛（Session 级，前端看不到 Run）。 */
  cancelling?: boolean;
};

export const ThreadContext = createContext<ThreadContextValue | null>(null);

/** 线程内部组件只在 Thread 下渲染；缺 Provider 是装配错误，直接暴露。 */
export function useThreadContext(): ThreadContextValue {
  const context = useContext(ThreadContext);
  if (!context) throw new Error("ThreadContext 只能在 Thread 内使用");
  return context;
}
