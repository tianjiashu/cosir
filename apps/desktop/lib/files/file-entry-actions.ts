import { copyText } from "@/lib/clipboard";
import { fileExits } from "@/lib/desktop-host/file-exits";
import { canCopyFiles, canSaveAs, copyFilesToClipboard, saveAs } from "@/lib/desktop-host/file-transfer";
import {
  LocalFileScope,
  type CopyablePathKind,
  type EntryLocator,
  type FileScope,
  type WorkspaceFileScope,
} from "@/lib/files/file-scope";
import { LocalPath } from "@/lib/files/local-path";
import type { LinkTarget } from "@/lib/links/resolve-link";
import { NO_CONVERSATION_REASON, type ConversationSink } from "@/lib/object-actions/conversation-sink";
import { ObjectAction, ObjectSubmenu, type ObjectMenuEntry } from "@/lib/object-actions/object-action";

/**
 * 来源里的一个条目：路径是来源自己的写法（工作区为相对根的路径，本机为 `LocalPath.text`）。`locator` 是条目里的位置
 * （链接的 `#L12`），「添加到对话」时带进胶囊，不丢。
 */
export type FileEntryRef = { path: string; directory: boolean; locator?: EntryLocator };

/** 条目在哪个来源里：对象定位到文件后，动作与拖动都按它取绝对路径与胶囊。 */
export type LocatedFileEntry = { scope: FileScope; entry: FileEntryRef };

export type FileEntryActionsOptions = {
  /** 「添加到对话」的去处：`useAddToConversation()` 的结果；没有对话输入框的界面为 null。 */
  conversation: ConversationSink | null;
  /** 在文件浏览器里打开它；已经身在文件浏览器里的菜单（目录树、搜索结果）不传，不给这一项。 */
  openInFileBrowser?: () => void;
  /**
   * 多选时一次作用于整组的动作（添加到对话、复制文件本身）作用的条目，缺省只有这一条；复制路径、另存为、打开与显示
   * 只对右键的这一条。
   */
  selection?: readonly FileEntryRef[];
  /** 日志里区分来源界面，如 `file_tree`、`conversation_link`。 */
  source: string;
  /** 条目读不了（断开的链接、没有权限，目录树里的 `unavailable`）：只能复制路径，添加禁用、没有打开、另存与显示。 */
  unavailable?: boolean;
};

const COPY_LABELS: Record<CopyablePathKind, (directory: boolean) => string> = {
  absolute: () => "绝对路径",
  relative: () => "相对路径",
  name: (directory) => (directory ? "文件夹名" : "文件名"),
};

/**
 * 一个文件或目录条目能做的事，是对象动作（`ObjectActions`）里「文件那一组」的唯一来源：目录树与文件名搜索的右键、
 * 交付物胶囊的「⋯」、对话里的文件链接、对应着文件的图片都从这里取，项、文案、顺序与可用条件只在这里。
 *
 * - 添加到对话：胶囊由来源给出（`FileScope.entryCapsule`，带上条目里的行号或页码）；不能加时置灰并写出原因。
 * - 复制 ▸：文件本身（宿主能把文件放进系统剪贴板时）、绝对路径、相对路径（只有工作区有）、名称。
 * - 另存为：只给文件，宿主有原生存储对话框时。
 * - 打开方式 ▸：在文件浏览器打开（调用方给出时）与交给系统的出口（`fileExits`，除「在 X 中显示」）。
 * - 在 X 中显示：系统文件管理器；没有桌面宿主时没有。
 */
export class FileEntryActions {
  private constructor(
    readonly add: ObjectAction,
    readonly copy: ObjectSubmenu,
    readonly saveAs: ObjectAction | null,
    readonly openWith: ObjectSubmenu | null,
    readonly reveal: ObjectAction | null,
  ) {}

  /** 来源里的一个条目。 */
  static of(scope: FileScope, entry: FileEntryRef, options: FileEntryActionsOptions): FileEntryActions {
    const { openInFileBrowser, selection = [entry], source, unavailable = false } = options;
    const absolutePath = scope.absolutePath(entry.path);
    const count = selection.length > 1 ? `（${selection.length}）` : "";
    return new FileEntryActions(
      FileEntryActions.addAction(scope, selection, count, options),
      new ObjectSubmenu("copy", "复制", [
        ...(canCopyFiles() && !unavailable
          ? [new ObjectAction("copy-file", `${entry.directory ? "文件夹" : "文件"}本身${count}`, () =>
            void copyFilesToClipboard(selection.map((item) => scope.absolutePath(item.path)), { source }))]
          : []),
        ...scope.copyablePaths(entry.path).map(({ kind, value }) => {
          const label = COPY_LABELS[kind](entry.directory);
          return new ObjectAction(`copy-${kind}`, label, () =>
            void copyText(value, { success: `已复制${label}`, logEvent: "file_path_copy_failed", logData: { kind, source } }));
        }),
      ]),
      canSaveAs() && !unavailable && !entry.directory
        ? new ObjectAction("save-as", "另存为", () => void saveAs({ path: absolutePath }, { source }))
        : null,
      FileEntryActions.openWithMenu(absolutePath, unavailable ? undefined : openInFileBrowser, unavailable),
      FileEntryActions.revealAction(absolutePath, unavailable),
    );
  }

  /**
   * 打开目标指向的条目（对话里的文件链接、交付物、图片对应的文件）：工作区路径用当前工作区（`conversation.fileScope`），
   * 工作区外的本机路径用本机来源；网址、页内锚点与只有文件名的提及不是条目，为 null。规则见 `locate`。
   */
  static forTarget(target: LinkTarget, options: FileEntryActionsOptions & { directory?: boolean }): FileEntryActions | null {
    const located = FileEntryActions.locate(target, options.conversation?.fileScope ?? null, options.directory ?? false);
    return located && FileEntryActions.of(located.scope, located.entry, options);
  }

  /**
   * 打开目标在哪个来源、是哪个条目；不是文件或目录时为 null。工作区路径要求有当前工作区，没有时为 null。本机路径的链接
   * 不知道是不是目录，由调用方给出（交付记录知道；对话里的链接按文件处理）；本机网页文件按它在工作区里的位置或本机路径
   * 处理。链接带的行号留在条目上。拖动（`useObjectDrag`）也从这里取绝对路径。
   */
  static locate(target: LinkTarget, workspaceScope: WorkspaceFileScope | null, directory: boolean): LocatedFileEntry | null {
    const local = (path: string, isDirectory: boolean, lines?: EntryLocator["lines"]): LocatedFileEntry =>
      ({ scope: LocalFileScope.instance, entry: { path, directory: isDirectory, ...(lines ? { locator: { lines } } : {}) } });
    switch (target.kind) {
      case "workspace":
        return workspaceScope && {
          scope: workspaceScope,
          entry: { path: target.path, directory: target.directory, ...(target.lines ? { locator: { lines: target.lines } } : {}) },
        };
      case "local-path":
        return local(target.path, directory, target.lines);
      case "reveal":
        return local(LocalPath.of(target.path).text, directory);
      case "page":
        if (!target.workspace) return local(LocalPath.of(target.path).text, false);
        return workspaceScope && { scope: workspaceScope, entry: { path: target.workspace.path, directory: false } };
      default:
        return null;
    }
  }

  /**
   * 菜单里的分组：添加到对话 ─ 复制 ▸ · 另存为 · 打开方式 ▸ · 在 X 中显示。
   *
   * `ofImage`：这是一张图片对应的文件（图片那一组在前）。图片组已经给了按路径另存，这里不再重复；图片组的「作为图片
   * 添加到对话」与这里的添加并存，两个同名项会让人分不清，所以这里改叫「作为文件添加到对话」（加的是文件指针）。
   */
  groups({ ofImage = false }: { ofImage?: boolean } = {}): ObjectMenuEntry[][] {
    const rest: ObjectMenuEntry[] = [this.copy];
    if (!ofImage && this.saveAs) rest.push(this.saveAs);
    if (this.openWith) rest.push(this.openWith);
    if (this.reveal) rest.push(this.reveal);
    const add = ofImage
      ? new ObjectAction(this.add.id, "作为文件添加到对话", this.add.run, { disabled: this.add.disabled, hint: this.add.hint })
      : this.add;
    return [[add], rest];
  }

  private static addAction(scope: FileScope, selection: readonly FileEntryRef[], count: string, options: FileEntryActionsOptions): ObjectAction {
    const { conversation, unavailable = false } = options;
    const workspace = scope.composerWorkspaceId;
    const reason = unavailable ? null : conversation ? conversation.unavailableReason(workspace) : NO_CONVERSATION_REASON;
    return new ObjectAction(
      "add-to-conversation",
      `添加到对话${count}`,
      () => void conversation?.add(workspace, selection.map((item) => scope.entryCapsule(item.path, item.directory, item.locator))),
      { disabled: unavailable || reason !== null, hint: reason },
    );
  }

  private static openWithMenu(absolutePath: string, openInFileBrowser: (() => void) | undefined, unavailable: boolean): ObjectSubmenu | null {
    const actions = [
      ...(openInFileBrowser ? [new ObjectAction("file-browser", "在文件浏览器中打开", openInFileBrowser)] : []),
      ...(unavailable ? [] : fileExits()).filter((exit) => exit.id !== "reveal")
        .map((exit) => new ObjectAction(exit.id, exit.label, () => exit.run(absolutePath))),
    ];
    return actions.length > 0 ? new ObjectSubmenu("open-with", "打开方式", actions) : null;
  }

  private static revealAction(absolutePath: string, unavailable: boolean): ObjectAction | null {
    const reveal = unavailable ? undefined : fileExits().find((exit) => exit.id === "reveal");
    return reveal ? new ObjectAction(reveal.id, reveal.label, () => reveal.run(absolutePath)) : null;
  }
}
