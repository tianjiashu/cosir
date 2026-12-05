/**
 * 停靠区的顶层标签：只是指向一份既有事实的定位器，自身不带内容。网页归宿主（`browser tab`），文件浏览器的
 * 根与当前文件归 `file-browser-store`（工作区按工作区、本机按标签 id），看板阅读状态归看板（`board-view-store`），提议编辑态归草稿（`proposal-draft-store`）。
 *
 * 标签在 store 里以字符串键保存（可比较、可序列化），用到时经 `DockTab.fromKey` 还原成对象；同一种标签一个子类，
 * `kind` 供内容注册表穷尽检查。
 */
export abstract class DockTab {
  abstract readonly kind: "browser-tab" | "workspace-files" | "local-folder" | "background-tasks" | "configuration-proposal";

  /** 在 store 与 DOM（`data-dock-tab`）里的身份。 */
  abstract get key(): string;

  /** 还原键；不认识的键是写入方的错误，直接抛出。 */
  static fromKey(key: string): DockTab {
    if (key === WorkspaceFilesDockTab.KEY) return new WorkspaceFilesDockTab();
    if (key === BackgroundTasksDockTab.KEY) return new BackgroundTasksDockTab();
    if (key.startsWith(BrowserDockTab.PREFIX)) return new BrowserDockTab(key.slice(BrowserDockTab.PREFIX.length));
    if (key.startsWith(LocalFolderDockTab.PREFIX)) return new LocalFolderDockTab(key.slice(LocalFolderDockTab.PREFIX.length));
    if (key.startsWith(ProposalReviewDockTab.PREFIX)) return new ProposalReviewDockTab(key.slice(ProposalReviewDockTab.PREFIX.length));
    throw new Error(`unknown dock tab key: ${key}`);
  }
}

/** 一个内置浏览器标签（宿主事实）；存在与否只看宿主镜像，store 只记它在标签条里的位置。 */
export class BrowserDockTab extends DockTab {
  static readonly PREFIX = "browser-tab:";
  readonly kind = "browser-tab";
  constructor(readonly tabId: string) { super(); }
  get key() { return `${BrowserDockTab.PREFIX}${this.tabId}`; }
  static keyOf(tabId: string) { return `${BrowserDockTab.PREFIX}${tabId}`; }
  static isKey(key: string) { return key.startsWith(BrowserDockTab.PREFIX); }
}

/** 工作区文件：内容按工作区，同一工作区的会话共用一份阅读状态。 */
export class WorkspaceFilesDockTab extends DockTab {
  static readonly KEY = "workspace-files";
  readonly kind = "workspace-files";
  get key() { return WorkspaceFilesDockTab.KEY; }
}

/**
 * 工作区外的一个本机文件夹：与「文件」同一种文件浏览器，根是这个文件夹。根能往上换，所以身份是 id，根与当前文件
 * 在 `file-browser-store`（`localBrowserKey(id)`）；阅读位置按文件记在 `reading-state-store`。
 */
export class LocalFolderDockTab extends DockTab {
  static readonly PREFIX = "local-folder:";
  readonly kind = "local-folder";
  constructor(readonly id: string) { super(); }
  get key() { return `${LocalFolderDockTab.PREFIX}${this.id}`; }
  static keyOf(id: string) { return `${LocalFolderDockTab.PREFIX}${id}`; }
  static isKey(key: string) { return key.startsWith(LocalFolderDockTab.PREFIX); }
  static idOf(key: string) { return key.slice(LocalFolderDockTab.PREFIX.length); }
}

/** 后台任务看板：显示标签组所属会话交出去的工作。 */
export class BackgroundTasksDockTab extends DockTab {
  static readonly KEY = "background-tasks";
  readonly kind = "background-tasks";
  get key() { return BackgroundTasksDockTab.KEY; }
}

/** 一次配置提议的审阅：标签组按会话存放，所以调用 id 足以定位。 */
export class ProposalReviewDockTab extends DockTab {
  static readonly PREFIX = "configuration-proposal:";
  readonly kind = "configuration-proposal";
  constructor(readonly toolCallId: string) { super(); }
  get key() { return `${ProposalReviewDockTab.PREFIX}${this.toolCallId}`; }
  static keyOf(toolCallId: string) { return `${ProposalReviewDockTab.PREFIX}${toolCallId}`; }
}
