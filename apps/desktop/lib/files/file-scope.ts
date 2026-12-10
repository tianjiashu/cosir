import { localFileCapsule, type Capsule } from "@/lib/assistant/capsules";
import { queryKeys } from "@/lib/query/query-keys";
import { workspaceDirectoryRef, workspaceFileRef, workspacePageRef } from "@/lib/workspace-references/ref-capsule";
import { parentPath } from "@/lib/files/file-tree-paths";
import { LocalPath } from "@/lib/files/local-path";
import type { LineRange, LocalPathLink, WorkspaceLink } from "@/lib/links/resolve-link";
import { workspaceRemoval } from "@/lib/removal/removal-registry";

/** 路径的一种复制写法：绝对路径（平台原生写法）、相对工作区根的路径、最后一段名称。 */
export type CopyablePathKind = "absolute" | "relative" | "name";
export type CopyablePath = { kind: CopyablePathKind; value: string };

/** 条目里的位置：源码行范围或 PDF 页码，至多给一个（链接带的 `#L12`、阅读器所在页）；目录没有位置。 */
export type EntryLocator = { lines?: LineRange; page?: number };

/**
 * 文件从哪来：一个工作区（路径相对它的根）或本机（绝对路径）。预览器只认 `FileSource`（来源 + 路径），文件浏览器
 * （目录树、路径行、文件名搜索、隐藏条目）只认来源加根，都不知道工作区；两种来源的差异只在这两个子类里：后端接口、
 * 查询缓存的范围、请求要不要带树根、绝对路径怎么得到、路径怎么给人看与复制、「添加到对话」产出什么。
 *
 * 隐藏规则是系统级一份、按绝对路径记（`lib/files/file-visibility`），与来源无关；来源只负责把自己的路径换成绝对路径
 * （`visibilityPath`），以及把规则里的绝对路径写回自己的写法（`describeIgnoredPath`）。
 *
 * 读取规则（受保护路径、设备文件）归后端；这里不做路径校验。
 */
export abstract class FileScope {
  /** 稳定身份：查询缓存的范围、文件监听登记、阅读状态都按它分。 */
  abstract readonly key: string;
  /** 查询键前缀：文件变化时整体失效这个范围。 */
  abstract readonly queryKey: readonly unknown[];
  /** 后端接口前缀（不含基地址），操作名接在后面。 */
  protected abstract readonly endpoint: string;
  /**
   * 「添加到对话」时要求输入框属于哪个工作区：工作区文件只能加进同一工作区的对话（相对路径换个工作区就指错了），
   * 本机文件写的是绝对路径，任何对话都能加，为 null。
   */
  abstract readonly composerWorkspaceId: number | null;

  /** 这个来源里一个文件的绝对路径，平台原生写法（交给系统的出口、复制绝对路径用）。 */
  abstract absolutePath(path: string): string;
  /** 隐藏规则里记的写法：绝对路径的唯一写法（`LocalPath.text`，与后端规则文件一致）。 */
  abstract visibilityPath(path: string): string;
  /**
   * 隐藏规则里的一条（绝对路径）在以 `root` 为根的浏览器里怎么显示：落在树根之下的为 `inTree`（排在前面），
   * 工作区写成相对路径（根本身为 `.`），其余一律是原生绝对路径——规则对所有来源生效，树外的条目也列出来、也能恢复。
   */
  abstract describeIgnoredPath(absolute: string, root: string): { label: string; inTree: boolean };
  /** 给人看的路径（文件名搜索结果的第二行）：工作区为相对路径，本机为原生绝对路径。 */
  abstract displayPath(path: string): string;
  /**
   * 一个条目（不带选区）「添加到对话」产出的胶囊：工作区为 `ref`（目录路径带尾斜杠），本机为 `file`
   * （目录路径以 `/` 结尾，见 `localFileCapsule`）。`locator` 是条目里的位置：工作区 `ref` 带上行范围或页码，
   * 模型按它直接读那一段；本机 `file` 的语法没有位置属性，只能给整个文件。
   */
  abstract entryCapsule(path: string, directory: boolean, locator?: EntryLocator): Capsule;
  /**
   * 一个路径能怎么复制，按「绝对路径、相对路径、名称」的顺序：本机没有相对路径。文案不在这里，
   * 由条目菜单（`FileEntryActions`，`lib/files/file-entry-actions`）给出。
   */
  abstract copyablePaths(path: string): CopyablePath[];
  /**
   * 文档里相对链接与图片的解析基准（`LinkBase.documentDir`）：工作区文档给工作区相对目录，本机文档给绝对目录，
   * 链接解析据此把相对路径拼成工作区路径或本机路径。
   */
  abstract documentDir(path: string): string;

  /**
   * 目录与文件名搜索请求要带的树根：目录链接是否成环取决于以哪里为根（后端按树根到当前目录的祖先链判定），搜索也只在
   * 树根之下找。工作区的根就是工作区根、后端已知，不带；本机标签的根随标签变（可往上换），必须带。
   */
  protected abstract treeRootParams(root: string): Record<string, string>;

  /** 树根 `root` 下目录 `path` 的一页。 */
  directoryUrl(root: string, path: string, cursor: string | undefined): string {
    return this.url("directory", { path, cursor, ...this.treeRootParams(root) });
  }

  /** 树根 `root` 下文件名搜索（`search` 流）的请求体；`offset` 由 `useStreamedSearch` 追加。 */
  filenameSearchBody(root: string, query: string, includeDirectories: boolean): Record<string, unknown> {
    return { query, include_directories: includeDirectories, ...this.treeRootParams(root) };
  }

  url(operation: string, params: Record<string, string | number | boolean | undefined> = {}): string {
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(params))
      if (value !== undefined) query.set(name, String(value));
    const search = query.toString();
    return `${this.endpoint}/${operation}${search ? `?${search}` : ""}`;
  }

  private readonly sources = new Map<string, FileSource>();

  /** 这个来源里的一个文件；同一路径始终是同一个对象（会作为 hook 依赖）。 */
  source(path: string): FileSource {
    let source = this.sources.get(path);
    if (!source) {
      source = new FileSource(this, path);
      this.sources.set(path, source);
    }
    return source;
  }
}

export class WorkspaceFileScope extends FileScope {
  private static readonly cache = new Map<string, WorkspaceFileScope>();
  readonly key: string;
  readonly queryKey: readonly unknown[];
  protected readonly endpoint: string;

  /**
   * 同一工作区（同一根目录）始终是同一个对象：来源会作为 hook 依赖，每次渲染新建会让订阅与查询反复重来。
   * 根目录参与身份：工作区记录被改到别处时换一个对象。
   */
  static of(workspaceId: number, rootPath: string): WorkspaceFileScope {
    const cacheKey = `${workspaceId}\u0000${rootPath}`;
    let scope = WorkspaceFileScope.cache.get(cacheKey);
    if (!scope) {
      scope = new WorkspaceFileScope(workspaceId, rootPath);
      WorkspaceFileScope.cache.set(cacheKey, scope);
    }
    return scope;
  }

  /** 工作区来源的身份只由工作区 id 决定（删除工作区时按它释放阅读状态，那时不必知道根目录）。 */
  static keyOf(workspaceId: number): string {
    return `${WorkspaceFileScope.KEY_PREFIX}${workspaceId}`;
  }

  /** 来源键、或这个来源里文件的键（`FileSource.key`）属于哪个工作区；不是工作区来源时为 null。 */
  static workspaceIdOf(key: string): number | null {
    const match = WorkspaceFileScope.KEY_PATTERN.exec(key);
    return match ? Number(match[1]) : null;
  }

  /** 工作区删除后丢掉它的来源对象（连同记下的文件对象）；还有人持有的旧对象照常可用，只是不再复用。 */
  static release(isGone: (workspaceId: number) => boolean): number[] {
    const released = new Set<number>();
    for (const [cacheKey, scope] of WorkspaceFileScope.cache) {
      if (!isGone(scope.workspaceId)) continue;
      WorkspaceFileScope.cache.delete(cacheKey);
      released.add(scope.workspaceId);
    }
    return [...released];
  }

  private static readonly KEY_PREFIX = "workspace:";
  private static readonly KEY_PATTERN = /^workspace:(\d+)(?::|$)/;

  private constructor(readonly workspaceId: number, readonly rootPath: string) {
    super();
    this.key = WorkspaceFileScope.keyOf(workspaceId);
    this.queryKey = queryKeys.files(workspaceId);
    this.endpoint = `/workspaces/${workspaceId}/files`;
  }

  get composerWorkspaceId(): number {
    return this.workspaceId;
  }

  /**
   * 工作区相对路径拼到根下（后端给出的工作区根是原生写法的绝对路径），给出平台原生写法（Windows 为 `C:\repo\src`）；
   * 根目录本身是空路径。用到时才解析根：还没有工作区的占位来源（根为 `""`）从不取绝对路径。
   */
  absolutePath(path: string): string {
    return LocalPath.of(this.rootPath).join(path).native;
  }

  visibilityPath(path: string): string {
    return LocalPath.of(this.rootPath).join(path).text;
  }

  describeIgnoredPath(absolute: string, root: string): { label: string; inTree: boolean } {
    const location = LocalPath.of(absolute);
    const workspaceRoot = LocalPath.of(this.rootPath);
    const relative = location.relativeTo(workspaceRoot);
    if (relative === null) return { label: location.native, inTree: false };
    return { label: relative || ".", inTree: workspaceRoot.join(root).contains(location) };
  }

  displayPath(path: string): string {
    return path;
  }

  entryCapsule(path: string, directory: boolean, locator: EntryLocator = {}): Capsule {
    if (directory) return workspaceDirectoryRef(path);
    return locator.page !== undefined ? workspacePageRef(path, locator.page) : workspaceFileRef(path, locator.lines);
  }

  copyablePaths(path: string): CopyablePath[] {
    const absolute = LocalPath.of(this.rootPath).join(path);
    return [
      { kind: "absolute", value: absolute.native },
      { kind: "relative", value: path || "." },
      { kind: "name", value: absolute.name },
    ];
  }

  documentDir(path: string): string {
    return parentPath(path);
  }

  protected treeRootParams(): Record<string, string> {
    return {};
  }
}

workspaceRemoval.register("workspace-file-scopes", (isGone) => WorkspaceFileScope.release(isGone));

export class LocalFileScope extends FileScope {
  static readonly instance = new LocalFileScope();
  readonly key = "local";
  readonly queryKey = queryKeys.localFiles();
  protected readonly endpoint = "/local-files";
  readonly composerWorkspaceId = null;

  private constructor() {
    super();
  }

  /** 本机路径存的是唯一写法（`/` 分隔），交给系统与复制时换成平台原生写法。 */
  absolutePath(path: string): string {
    return LocalPath.of(path).native;
  }

  visibilityPath(path: string): string {
    return path;
  }

  describeIgnoredPath(absolute: string, root: string): { label: string; inTree: boolean } {
    const location = LocalPath.of(absolute);
    return { label: location.native, inTree: LocalPath.of(root).contains(location) };
  }

  displayPath(path: string): string {
    return LocalPath.of(path).native;
  }

  entryCapsule(path: string, directory: boolean): Capsule {
    return localFileCapsule(path, directory);
  }

  copyablePaths(path: string): CopyablePath[] {
    const location = LocalPath.of(path);
    return [{ kind: "absolute", value: location.native }, { kind: "name", value: location.name }];
  }

  documentDir(path: string): string {
    return LocalPath.of(path).parent().text;
  }

  protected treeRootParams(root: string): Record<string, string> {
    return { root };
  }
}

/** 一个文件：来源加来源里的路径（工作区为相对路径，本机为绝对路径）。 */
export class FileSource {
  constructor(readonly scope: FileScope, readonly path: string) {}

  /**
   * 链接指向的文件从哪个来源读：工作区路径读当前工作区（与文件浏览器同一份缓存与监听），本机路径读本机来源。
   * 工作区路径要求有当前工作区，没有时为 null。文档里的图片与交付物共用这一条，两处读图规则一致。
   */
  static of(target: WorkspaceLink | LocalPathLink, workspace: WorkspaceFileScope | null): FileSource | null {
    if (target.kind === "local-path") return LocalFileScope.instance.source(target.path);
    return workspace?.source(target.path) ?? null;
  }

  /** 稳定身份：阅读状态按它记。 */
  get key(): string {
    return `${this.scope.key}:${this.path}`;
  }

  get absolutePath(): string {
    return this.scope.absolutePath(this.path);
  }
}
