import type { ComponentType } from "react";

import { BackgroundTasksSurface } from "./background-tasks/background-tasks-surface";
import { AgentConfigurationDraftSurface } from "./agent-configuration-draft-surface";
import type { Workspace } from "@/lib/api/workspaces";
import type { WorkbenchTab } from "@/lib/workbench/workbench-tab-types";

type SurfaceProps<K extends WorkbenchTab["kind"]> = {
  workspace: Workspace;
  tab: Extract<WorkbenchTab, { kind: K }>;
  /** 聚焦会话：看板标签显示它的看板。 */
  boardSessionId: number | null;
  onClose: () => void;
};

/**
 * Workbench 面板注册表：每种标签 kind 恰好对应一个面板，漏写或多写都在编译期报错。
 * 标签只由前端按 kind 创建，因此没有运行时的未知类型回退。
 */
const workbenchSurfaces: { [K in WorkbenchTab["kind"]]: ComponentType<SurfaceProps<K>> } = {
  "background-tasks": ({ workspace, tab, boardSessionId }) => (
    <BackgroundTasksSurface workspaceId={workspace.workspace_id} tab={tab} boardSessionId={boardSessionId} />
  ),
  "agent-configuration-draft": ({ workspace, tab, onClose }) => (
    <AgentConfigurationDraftSurface workspaceId={workspace.workspace_id} tab={tab} onClose={onClose} />
  ),
};

export function WorkbenchSurface(props: SurfaceProps<WorkbenchTab["kind"]>) {
  const Surface = workbenchSurfaces[props.tab.kind] as ComponentType<SurfaceProps<WorkbenchTab["kind"]>>;
  return <Surface {...props} />;
}
