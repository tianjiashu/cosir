import type { ComponentType } from "react";

import type { AsideCardId } from "@/lib/conversation-aside/conversation-aside-store";

import { BackgroundTasksActions, BackgroundTasksBody, BackgroundTasksSummary, useBackgroundTasksHasContent } from "./background-tasks-card";
import { ContextBody, ContextSummary, useContextHasContent } from "./context-card";
import { OutputsBody, OutputsSummary, useOutputsHasContent } from "./outputs-card";

type AsideCardDefinition = {
  title: string;
  /** 这张卡此刻有没有可说的，没有时卡片不渲染。只管自己这张：侧栏在不在由对话开始了没有决定，见 `ConversationAsidePanel`。 */
  useHasContent: (sessionId: number | null) => boolean;
  /** 折叠时标题行右侧的一句摘要。 */
  Summary: ComponentType<{ sessionId: number }>;
  /** 标题行右侧的卡片级操作，折叠与展开时都在；没有可做的事时自己返回 null。 */
  Actions?: ComponentType<{ sessionId: number }>;
  Body: ComponentType<{ sessionId: number }>;
};

/**
 * 会话侧栏的卡片注册表：每个登记的卡片 id 恰好一个实现，漏写或多写编译期报错。
 * 新增卡片：在 `CONVERSATION_ASIDE_CARD_IDS` 登记 id，再在这里补实现；外壳（折叠、拖拽、偏好、显隐）不用动。
 */
export const CONVERSATION_ASIDE_CARDS: Record<AsideCardId, AsideCardDefinition> = {
  context: { title: "上下文", useHasContent: useContextHasContent, Summary: ContextSummary, Body: ContextBody },
  "background-tasks": { title: "后台任务", useHasContent: useBackgroundTasksHasContent, Summary: BackgroundTasksSummary, Actions: BackgroundTasksActions, Body: BackgroundTasksBody },
  outputs: { title: "产出", useHasContent: useOutputsHasContent, Summary: OutputsSummary, Body: OutputsBody },
};
