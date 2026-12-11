import type { ConversationItem } from "@/lib/assistant/composer/conversation-item";
import type { WorkspaceFileScope } from "@/lib/files/file-scope";

/**
 * 对象动作看到的「添加到对话」通道：组件层 `useAddToConversation()`（`components/add-to-conversation`）的结果直接传进来，
 * lib 不依赖组件层，所以这里只写它用到的形状；没有对话输入框的界面传 null。
 *
 * - `canAdd`：这个工作区要求（`FileScope.composerWorkspaceId`，不绑工作区为 null）下能不能添加；不能时没有这一项。
 * - `fileScope`：当前工作区的文件来源，工作区路径的对象据此定位；没有工作区为 null。
 */
export type ConversationSink = {
  fileScope: WorkspaceFileScope | null;
  canAdd: (workspace: number | null) => boolean;
  add: (workspace: number | null, items: ConversationItem[]) => Promise<void>;
};
