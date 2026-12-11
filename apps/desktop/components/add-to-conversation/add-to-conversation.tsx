import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import type { ConversationItem } from "@/lib/assistant/composer/conversation-item";
import { getDirectory, getFileInfo } from "@/lib/api/workspace-files";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { frontendLog } from "@/lib/logging/frontend-log";
import { refIsDirectory, refWorkspacePath } from "@/lib/workspace-references/ref-capsule";
import { WorkspaceFileScope } from "@/lib/files/file-scope";

export type { ConversationItem } from "@/lib/assistant/composer/conversation-item";

/** 输入框一侧的接收方：胶囊插在光标处，摘录进输入框上方的摘录条，图片进附件。 */
type Receiver = (items: ConversationItem[]) => void;
export type AddToConversation = {
  target: string | null;
  workspaceId: number | null;
  workspaceRoot: string;
  workspaceName: string;
  /** 当前工作区的文件来源（`workspaceId` 与 `workspaceRoot` 合成）；没有工作区为 null。 */
  fileScope: WorkspaceFileScope | null;
  register: (target: string, receiver: Receiver) => () => void;
  /**
   * 此刻能不能添加；入口据此决定出不出现，用不了就不出现，不置灰。
   *
   * `workspace` 是这些东西要求的工作区（`FileScope.composerWorkspaceId`）：工作区文件、引用与来自工作区文件的摘录
   * 只能加进同一工作区的会话；不绑工作区的（本机文件、图片、对话 / 终端 / 网页里的摘录）传 null，任何会话都能加。
   */
  canAdd: (workspace: number | null) => boolean;
  /**
   * 前台会话的输入框还放得下多少字的摘录，由那个输入框报告（`reportQuoteRoom`），草稿里的摘录一变就跟着变。还没报告时
   * （刚切过来）不限：字数无从说起，加不加得上由 `add` 说明。
   */
  quoteRoom: number;
  reportQuoteRoom: (target: string, room: number) => void;
  /** 迟到回调用：读最新工作区，不随发起组件的渲染闭包过期。 */
  isCurrentWorkspace: (workspace: number) => boolean;
  /** 迟到回调用：此刻的前台会话是不是它，不随发起组件的渲染闭包过期。 */
  isCurrentTarget: (target: string | null) => boolean;
  /**
   * 唯一的添加边界：开头与读完文件信息后各确认一次目标输入框仍是前台会话的（可能刚切走），不是就提示原因、不插入；工作区引用逐条确认目标仍然
   * 存在（文件读一次文件信息、目录读一次目录页），不存在的逐条提示且不插入。本机文件与 Skill 由后端在发送时校验，
   * 摘录自带原文（出处会话就是目标会话时去掉会话编号，「是不是自己」只在这里判断），图片由输入框取字节时报告失败，都不在这里查。去重（同一胶囊不插两次）归接收方。
   */
  add: (workspace: number | null, items: ConversationItem[]) => Promise<void>;
};
const Context = createContext<AddToConversation | null>(null);
export const AddToConversationTarget = createContext<string | null>(null);
export const useAddToConversation = () => useContext(Context);

/**
 * 所有来源「添加到对话」的唯一通道：文件树、文件搜索、阅读器、交付物、各处选区浮条与右键菜单、图片、终端都经
 * `add` 把东西交给当前可见会话的输入框，入口只负责产出 `ConversationItem` 并按 `canAdd` 决定出不出现。
 *
 * 只连接当前可见的输入框（`target` 是前台会话的 `session:<id>`，不在对话页时为 null）：后台保活的会话也挂着输入框，
 * 插进去用户看不见，容易插错会话。
 */
export function AddToConversationProvider({
  target,
  workspaceId,
  workspaceRoot,
  workspaceName,
  children,
}: {
  target: string | null;
  workspaceId: number | null;
  workspaceRoot: string;
  workspaceName: string;
  children: ReactNode;
}) {
  const current = useRef({ target, workspaceId, workspaceRoot });
  current.current = { target, workspaceId, workspaceRoot };
  const receivers = useRef<{ target: string; receiver: Receiver }[]>([]);
  const register = useCallback((key: string, receiver: Receiver) => {
    const entry = { target: key, receiver };
    receivers.current.push(entry);
    return () => {
      receivers.current = receivers.current.filter((item) => item !== entry);
    };
  }, []);
  /**
   * 此刻能接收的输入框：前台会话最近登记的那个；不能加时给原因。`add` 在开头与读完文件信息后各问一次——两次之间
   * 用户可能已切走（输入框随之注销，后台保活的会话也挂着输入框），迟到的结果不能落进看不见的草稿。
   */
  const destinationFor = useCallback((workspace: number | null): { target: string; receiver: Receiver } | { reason: string } => {
    const reason = unavailableReasonFor(current.current.target, current.current.workspaceId, workspace);
    if (reason !== null) return { reason };
    const destination = receivers.current.at(-1);
    // 输入框可能刚随切走的会话卸载：最近登记的接收方不是前台会话的，同样按「没有打开会话」提示。
    if (!destination || destination.target !== current.current.target) return { reason: "先打开一个会话" };
    return { target: destination.target, receiver: destination.receiver };
  }, []);
  const add = useCallback(
    async (workspace: number | null, items: ConversationItem[]) => {
      const before = destinationFor(workspace);
      if ("reason" in before) {
        toast.error(before.reason);
        void frontendLog("INFO", "add_to_conversation_unavailable", "当前不能添加到对话", {
          data: { reason: before.reason, workspaceId: workspace, count: items.length },
        });
        return;
      }
      const accepted: ConversationItem[] = [];
      const failed: string[] = [];
      for (const item of items) {
        try {
          if (workspace !== null) await confirmWorkspaceTarget(WorkspaceFileScope.of(workspace, current.current.workspaceRoot), item);
          accepted.push(relativeToConversation(item, before.target));
        } catch (error) {
          failed.push(
            `${item.kind === "ref" ? item.path || "工作区" : item.kind}：${userErrorMessage(error, "添加失败")}`,
          );
          void frontendLog(
            "WARNING",
            "workspace_reference_missing",
            "工作区引用不存在",
            { error, data: { workspaceId: workspace, item } },
          );
        }
      }
      const after = destinationFor(workspace);
      // 按会话比，不按回调比：同一个输入框会随渲染重新登记（回调换了），它仍是用户眼前这个。
      if (accepted.length && ("reason" in after || after.target !== before.target)) {
        toast.error("会话已切换，没有添加到对话");
        void frontendLog("INFO", "add_to_conversation_destination_changed", "确认文件期间会话已切换，放弃添加", {
          data: { workspaceId: workspace, count: accepted.length },
        });
        return;
      }
      if (accepted.length && "receiver" in after) after.receiver(accepted);
      if (failed.length) toast.error(failed.join("\n"), { duration: 8000 });
    },
    [destinationFor],
  );
  const canAdd = useCallback(
    (workspace: number | null) => unavailableReasonFor(target, workspaceId, workspace) === null,
    [target, workspaceId],
  );
  const [reported, setReported] = useState<{ target: string; room: number } | null>(null);
  const quoteRoom = reported && reported.target === target ? reported.room : Infinity;
  const reportQuoteRoom = useCallback((key: string, room: number) => setReported({ target: key, room }), []);
  const isCurrentWorkspace = useCallback((workspace: number) => workspace === current.current.workspaceId, []);
  const isCurrentTarget = useCallback((key: string | null) => key === current.current.target, []);
  const fileScope = workspaceId === null ? null : WorkspaceFileScope.of(workspaceId, workspaceRoot);
  const value = useMemo(
    () => ({
      target,
      workspaceId,
      workspaceRoot,
      workspaceName,
      fileScope,
      register,
      canAdd,
      quoteRoom,
      reportQuoteRoom,
      isCurrentTarget,
      isCurrentWorkspace,
      add,
    }),
    [target, workspaceId, workspaceRoot, workspaceName, fileScope, register, canAdd, quoteRoom, reportQuoteRoom, isCurrentTarget, isCurrentWorkspace, add],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/**
 * 渲染期的 `canAdd` 与 `add` 时的复核共用这一条规则（后者读最新值，并把原因提示出来）。工作区归属还在加载（`current` 为 null）时，
 * 绑工作区的东西说不准属于谁，按「还在加载」提示，不说成另一个工作区。
 */
function unavailableReasonFor(target: string | null, current: number | null, workspace: number | null): string | null {
  if (target === null) return "先打开一个会话";
  if (workspace === null || workspace === current) return null;
  return current === null ? "会话的工作区还在加载，稍后再试" : "这个文件属于另一个工作区";
}

/**
 * 摘录出处里的会话编号是绝对的，这里换成相对目标会话的：来自目标会话自己的不写，模型据此读成「你说的」。主 Agent 写给
 * 子 Agent 的任务说明摘回主会话，因此也是它自己的话。
 */
function relativeToConversation(item: ConversationItem, target: string): ConversationItem {
  if (item.kind !== "quote" || `session:${item.session}` !== target) return item;
  return { ...item, session: undefined, name: undefined };
}

/**
 * 工作区引用在插入前确认目标存在（目录读目录页、文件读文件信息），读取失败（不存在、无权限）即不插入。
 * 本机文件与 Skill 不经过工作区文件接口，交给后端发送时校验。
 */
async function confirmWorkspaceTarget(scope: WorkspaceFileScope, item: ConversationItem): Promise<void> {
  if (item.kind !== "ref") return;
  const path = refWorkspacePath(item);
  if (refIsDirectory(item)) await getDirectory(scope, "", path, undefined);
  else await getFileInfo(scope, path);
}
