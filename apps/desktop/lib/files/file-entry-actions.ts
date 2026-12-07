import type { Capsule } from "@/lib/assistant/capsules";
import { copyText } from "@/lib/clipboard";
import { fileExits } from "@/lib/desktop-host/file-exits";
import { LocalFileScope, type CopyablePathKind, type FileScope, type WorkspaceFileScope } from "@/lib/files/file-scope";
import { LocalPath } from "@/lib/files/local-path";
import type { LinkTarget } from "@/lib/links/resolve-link";

/** 来源里的一个条目：路径是来源自己的写法（工作区为相对根的路径，本机为 `LocalPath.text`）。 */
export type FileEntryRef = { path: string; directory: boolean };

/** 菜单里的一项：文案、是否可点与点击后做什么；失败的提示与日志已在 `run` 里处理。 */
export type FileEntryAction = { id: string; label: string; disabled: boolean; run: () => void };

/** 「添加到对话」的去处：`useReferenceBridge()` 的结果直接传进来；没有对话输入框的界面为 null。 */
type ConversationSink = {
  canAdd: (workspace: number | null) => boolean;
  add: (workspace: number | null, capsules: Capsule[]) => Promise<void>;
};

type FileEntryActionsOptions = {
  bridge: ConversationSink | null;
  /** 在文件浏览器里打开它；已经身在文件浏览器里的菜单（目录树、搜索结果）不传，不给这一项。 */
  openInFileBrowser?: () => void;
  /** 「添加到对话」一次加入的条目：多选时是整组，缺省只有这一条。 */
  addEntries?: readonly FileEntryRef[];
  /** 日志里区分来源界面，如 `file_tree`、`conversation_link`。 */
  source: string;
  /** 条目读不了（断开的链接、没有权限，目录树里的 `unavailable`）：只能复制路径，添加禁用、没有打开与显示。 */
  unavailable?: boolean;
};

const COPY_LABELS: Record<CopyablePathKind, (directory: boolean) => string> = {
  absolute: () => "绝对路径",
  relative: () => "相对路径",
  name: (directory) => (directory ? "文件夹名" : "文件名"),
};

/**
 * 一个文件或目录条目能做的事，所有「对条目给出菜单」的界面（目录树与文件名搜索的右键、交付物胶囊的「更多」、
 * 对话里的文件链接）都从这一份生成，项、文案、顺序与可用条件只在这里：
 *
 * - 添加到对话：胶囊由来源给出（`FileScope.entryCapsule`），输入框不接受（不可见、工作区不同）时禁用。
 * - 复制：绝对路径、相对路径（只有工作区有）、名称，写法由来源给出（`FileScope.copyablePaths`）。
 * - 打开方式：在文件浏览器打开（调用方给出时）与交给系统的出口（`fileExits`，除「在 X 中显示」）。
 * - 在 X 中显示：系统文件管理器；没有桌面宿主时没有。
 *
 * 渲染在 `components/files/file-entry-menu-items`，同时用于右键菜单与下拉菜单。
 */
export class FileEntryActions {
  private constructor(
    readonly add: FileEntryAction,
    readonly copies: readonly FileEntryAction[],
    readonly openWith: readonly FileEntryAction[],
    readonly reveal: FileEntryAction | null,
  ) {}

  /** 来源里的一个条目。 */
  static of(scope: FileScope, entry: FileEntryRef, options: FileEntryActionsOptions): FileEntryActions {
    const { bridge, openInFileBrowser, addEntries = [entry], source, unavailable = false } = options;
    const workspace = scope.composerWorkspaceId;
    const absolutePath = scope.absolutePath(entry.path);
    const add: FileEntryAction = {
      id: "add-to-conversation",
      label: addEntries.length > 1 ? `添加到对话（${addEntries.length}）` : "添加到对话",
      disabled: unavailable || !bridge?.canAdd(workspace),
      run: () => void bridge?.add(workspace, addEntries.map((item) => scope.entryCapsule(item.path, item.directory))),
    };
    const copies = scope.copyablePaths(entry.path).map(({ kind, value }): FileEntryAction => {
      const label = COPY_LABELS[kind](entry.directory);
      return {
        id: `copy-${kind}`,
        label,
        disabled: false,
        run: () => void copyText(value, { success: `已复制${label}`, logEvent: "file_path_copy_failed", logData: { kind, source } }),
      };
    });
    const exits = unavailable ? [] : fileExits();
    const openWith: FileEntryAction[] = [
      ...(openInFileBrowser && !unavailable ? [{ id: "file-browser", label: "在文件浏览器中打开", disabled: false, run: openInFileBrowser }] : []),
      ...exits.filter((exit) => exit.id !== "reveal")
        .map((exit) => ({ id: exit.id, label: exit.label, disabled: false, run: () => exit.run(absolutePath) })),
    ];
    const reveal = exits.find((exit) => exit.id === "reveal");
    return new FileEntryActions(
      add,
      copies,
      openWith,
      reveal ? { id: reveal.id, label: reveal.label, disabled: false, run: () => reveal.run(absolutePath) } : null,
    );
  }

  /**
   * 打开目标指向的条目（对话里的文件链接、交付物）：工作区路径用当前工作区的来源，工作区外的本机路径用本机来源，
   * 本机网页文件按它在工作区里的位置或本机路径处理；网址、页内锚点与只有文件名的提及不是条目，为 null。
   * 本机路径的链接不知道是不是目录，由调用方给出（交付记录知道；对话里的链接按文件处理）。
   * 工作区路径要求有当前工作区（`bridge.fileScope`），没有时为 null。
   */
  static forTarget(
    target: LinkTarget,
    workspaceScope: WorkspaceFileScope | null,
    options: FileEntryActionsOptions & { directory?: boolean },
  ): FileEntryActions | null {
    const location = FileEntryActions.locate(target, options.directory ?? false);
    if (location === null) return null;
    const scope = location.workspace ? workspaceScope : LocalFileScope.instance;
    return scope ? FileEntryActions.of(scope, location.entry, options) : null;
  }

  /** 打开目标在哪个来源、是哪个条目；不是文件或目录时为 null。 */
  private static locate(target: LinkTarget, directory: boolean): { workspace: boolean; entry: FileEntryRef } | null {
    switch (target.kind) {
      case "workspace":
        return { workspace: true, entry: { path: target.path, directory: target.directory } };
      case "local-path":
        return { workspace: false, entry: { path: target.path, directory } };
      case "reveal":
        return { workspace: false, entry: { path: LocalPath.of(target.path).text, directory } };
      case "page":
        return target.workspace
          ? { workspace: true, entry: { path: target.workspace.path, directory: false } }
          : { workspace: false, entry: { path: LocalPath.of(target.path).text, directory: false } };
      default:
        return null;
    }
  }
}
