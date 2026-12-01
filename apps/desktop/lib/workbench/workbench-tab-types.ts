import type { AgentEditorSession } from "@/lib/agent-editor/agent-editor-session";

/**
 * 看板里打开的子会话：属于哪个会话的看板（`ownerSessionId`），看的是哪个会话（任意委派会话，含孙会话）。
 * 只在所属会话就是看板此刻显示的会话时生效，换到别的会话看板回到列表。
 */
export type BoardFocus = { ownerSessionId: number; sessionId: number; title: string };

/**
 * 「后台任务」标签（对齐 Claude Code 工作台的 Background tasks）：一个工作区一个，显示聚焦会话的看板——看板条目
 * 只在会话页挂着时有镜像（`background-tasks-store`），所以跟随聚焦会话而不是按会话各开一个。标签只存阅读状态：
 * 子会话视图与一次性的定位意图（滚到那一条后清掉）。标签按工作区分桶存放（见 store），自身不记工作区。
 */
export type WorkbenchBackgroundTasksTab = {
  id: "background-tasks";
  kind: "background-tasks";
  title: string;
  focus: BoardFocus | null;
  reveal: { ownerSessionId: number; rowKey: string } | null;
};

/** 工具生成的子 Agent 配置草稿；编辑状态全部归会话，标签只负责定位与展示。 */
export type WorkbenchAgentConfigurationDraftTab = {
  id: `agent-config-draft:${string}`;
  kind: "agent-configuration-draft";
  /** 提出草稿的对话 Session；Session 删除时标签随之移除。 */
  sessionId: number;
  toolCallId: string;
  title: string;
  session: AgentEditorSession;
};

export type WorkbenchDraftTab = WorkbenchAgentConfigurationDraftTab;

/** 工作台只放后台任务看板与配置草稿；文件与内置浏览器是各自独立的停靠面板（`lib/layout/dock-store.ts`）。 */
export type WorkbenchTab =
  | WorkbenchBackgroundTasksTab
  | WorkbenchDraftTab;
