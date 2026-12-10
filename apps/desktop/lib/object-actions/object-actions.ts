import { copyText } from "@/lib/clipboard";
import { canSaveAs, saveAs } from "@/lib/desktop-host/file-transfer";
import { FileEntryActions, type FileEntryActionsOptions, type FileEntryRef } from "@/lib/files/file-entry-actions";
import { imageFileName } from "@/lib/files/file-name";
import type { FileScope } from "@/lib/files/file-scope";
import type { LinkTarget, WebLink } from "@/lib/links/resolve-link";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { NO_CONVERSATION_REASON, type ConversationSink } from "./conversation-sink";
import { ObjectAction, type ObjectMenuEntry } from "./object-action";
import type { ImageObjectTarget, ObjectTarget } from "./object-targets";

/**
 * 对象动作要的打开能力：组件层的链接打开器（`useOpenLink`）直接传进来，与点击走同一条路（安全确认、内置浏览器归属）。
 * lib 不依赖组件层，这里只写用到的形状。
 */
type ObjectLinkOpener = {
  canOpenInBrowser: boolean;
  open: (target: LinkTarget) => void;
  openWebIn: (target: WebLink, where: "browser" | "system") => void;
};

/** 调用方给的「打开」：文案随界面（打开、查看……），放在菜单最前；点击本身就是打开的地方（右键菜单）不给。 */
export type ObjectOpen = { label: string; run: () => void };

export type ObjectActionContext = {
  conversation: ConversationSink | null;
  links: ObjectLinkOpener;
  open?: ObjectOpen;
  /** 日志里区分来源界面，如 `conversation_link`、`deliverable`。 */
  source: string;
  /** 界面本身就是这个对象所对应文件的阅读器（文件预览里的图片）：不给「在文件浏览器中打开」，打开的就是眼前这个。 */
  currentFile?: boolean;
};

/**
 * 一个对象能做的事，按种类给出，是右键菜单、悬停「⋯」与将来的工具栏的唯一来源（渲染在
 * `components/object-actions/object-menu-items`）。分组之间画分隔线，空组不出现。
 *
 * - 文件与目录：文件那一组（`FileEntryActions`）。本机网页文件在前面多一项「在内置浏览器打开」。
 * - 图片：复制图片 · 另存为 · 作为图片添加到对话；对应着文件时（交付、读图）再接这个文件的那一组，另存为按路径、
 *   文件那一组不再重复另存为；没有文件时另存为取原图字节。
 * - 网址：在内置浏览器打开（有所属 Session 的桌面宿主里）· 用默认浏览器打开 · 复制链接；邮件地址用邮件应用打开、复制地址。
 * - 页内锚点、只有文件名的提及：没有动作（`isActionable` 为假）。
 */
export class ObjectActions {
  private constructor(readonly groups: readonly (readonly ObjectMenuEntry[])[]) {}

  get empty(): boolean {
    return this.groups.length === 0;
  }

  /** 右键或「⋯」命中的对象。 */
  static forTarget(target: ObjectTarget, context: ObjectActionContext): ObjectActions {
    const opening = context.open ? [[new ObjectAction("open", context.open.label, context.open.run)]] : [];
    return ObjectActions.of([...opening, ...(target.kind === "image"
      ? ObjectActions.imageGroups(target, context)
      : ObjectActions.linkGroups(target.target, target.directory ?? false, context))]);
  }

  /** 文件浏览器里的条目（目录树、文件名搜索、路径行）：来源与条目已知，不经链接目标。 */
  static forFileEntry(scope: FileScope, entry: FileEntryRef, options: FileEntryActionsOptions): ObjectActions {
    return ObjectActions.of(FileEntryActions.of(scope, entry, options).groups());
  }

  /**
   * 对象有没有动作，只看种类、不需要打开器与对话通道：右键菜单在打开那一刻据此决定要不要对象这一层（各层都空时不开菜单）。
   * 不在这里读当前工作区：右键菜单包着每条消息，订阅对话通道会让工作区变化时全部消息重渲染。代价是工作区路径在没有
   * 工作区时这一层渲染为空（工作区路径只在有工作区时才解析得出，属少见情形）。
   */
  static isActionable(target: ObjectTarget): boolean {
    return target.kind === "image" || (target.target.kind !== "anchor" && target.target.kind !== "filename-search");
  }

  private static of(groups: readonly (readonly ObjectMenuEntry[])[]): ObjectActions {
    return new ObjectActions(groups.filter((group) => group.length > 0));
  }

  private static linkGroups(target: LinkTarget, directory: boolean, context: ObjectActionContext): ObjectMenuEntry[][] {
    if (target.kind === "web") return [ObjectActions.webActions(target, context)];
    const { links, conversation, source } = context;
    // 「在文件浏览器中打开」只给能在文件浏览器里看的位置；本机网页文件打开它在工作区里的位置。
    const browsable = target.kind === "page" ? target.workspace : target.kind === "workspace" || target.kind === "local-path" ? target : null;
    const file = FileEntryActions.forTarget(target, {
      conversation,
      directory,
      source,
      openInFileBrowser: browsable ? () => links.open(browsable) : undefined,
    });
    if (!file) return [];
    const page = target.kind === "page" ? [[new ObjectAction("open-in-browser", "在内置浏览器打开", () => links.open(target))]] : [];
    return [...page, ...file.groups()];
  }

  private static webActions(target: WebLink, { links }: ObjectActionContext): ObjectAction[] {
    if (target.reach === "mail") {
      const address = target.url.replace(/^mailto:/i, "");
      return [
        new ObjectAction("open-mail", "用邮件应用打开", () => links.openWebIn(target, "system")),
        new ObjectAction("copy-mail", "复制邮件地址", () =>
          void copyText(address, { success: "已复制邮件地址", logEvent: "link_copy_failed", logData: { kind: "mail" } })),
      ];
    }
    return [
      ...(links.canOpenInBrowser ? [new ObjectAction("open-in-browser", "在内置浏览器打开", () => links.openWebIn(target, "browser"))] : []),
      new ObjectAction("open-in-system", "用默认浏览器打开", () => links.openWebIn(target, "system")),
      new ObjectAction("copy-link", "复制链接", () =>
        void copyText(target.url, { success: "已复制链接", logEvent: "link_copy_failed", logData: { kind: "web", reach: target.reach } })),
    ];
  }

  private static imageGroups(target: ImageObjectTarget, context: ObjectActionContext): ObjectMenuEntry[][] {
    const { conversation, links, source, currentFile } = context;
    const located = target.file && FileEntryActions.locate(target.file, conversation?.fileScope ?? null, false);
    const absolutePath = located ? located.scope.absolutePath(located.entry.path) : null;
    const reason = conversation ? conversation.unavailableReason(null) : NO_CONVERSATION_REASON;
    const image: ObjectMenuEntry[] = [
      new ObjectAction("copy-image", "复制图片", () =>
        void copyText({ image: target.src }, { success: "已复制图片", logEvent: "image_copy_failed", logData: { src: target.src } })),
      ...(canSaveAs()
        ? [new ObjectAction("save-as", "另存为", () => absolutePath !== null
          ? void saveAs({ path: absolutePath }, { source })
          : void ObjectActions.saveImageBytes(target, source))]
        : []),
      new ObjectAction(
        "add-image-to-conversation",
        "作为图片添加到对话",
        () => void conversation?.add(null, [{ kind: "image", src: target.src, name: target.name }]),
        { disabled: reason !== null, hint: reason },
      ),
    ];
    if (!located || !target.file) return [image];
    const openInFileBrowser = currentFile ? undefined : () => links.open(target.file!);
    const file = FileEntryActions.of(located.scope, located.entry, { conversation, source, openInFileBrowser });
    return [image, ...file.groups({ ofImage: true })];
  }

  /**
   * 没有对应文件的图片（用户附件、截图）另存为：取原图字节交给宿主的存储对话框。地址是应用自己的资源地址，同源可读；
   * 读取失败在这里提示与记日志，存储本身的失败由宿主封装（`saveAs`）处理。
   */
  private static async saveImageBytes(target: ImageObjectTarget, source: string): Promise<void> {
    let bytes: Uint8Array;
    let name: string;
    try {
      const response = await fetch(target.src);
      if (!response.ok) throw new Error(`读取图片失败：HTTP ${response.status}`);
      bytes = new Uint8Array(await response.arrayBuffer());
      name = imageFileName(target.name, response.headers.get("content-type"));
    } catch (error) {
      notify.error("无法另存图片", { error, fallback: "读取图片失败" });
      void frontendLog("WARNING", "image_save_as_read_failed", "另存图片时读取原图失败", { data: { source }, error });
      return;
    }
    saveAs({ bytes, name }, { source });
  }
}
