import { isLocalNetworkHost } from "@/electron/shared/local-network-host";
import type { TransportDeliverable } from "@/lib/assistant/contract";
import { desktopHost } from "@/lib/desktop-host";
import { fileExtension } from "@/lib/files/file-name";
import { LocalPath } from "@/lib/files/local-path";

/** 行范围，1 起算、闭区间。 */
export type LineRange = { start: number; end: number };

/** 确定的工作区地址；path 是工作区相对路径，不代表文件存在。 */
export type WorkspaceLink = { kind: "workspace"; path: string; directory: boolean; lines?: LineRange };
/** 只有文件名的提及：用户选择候选，不能以根目录或搜索排序推断身份。 */
export type FilenameSearch = { kind: "filename-search"; query: string; lines?: LineRange };

/**
 * 网页或邮件地址。`reach` 说地址落在哪：公网站点、本机或局域网主机（`isLocalNetworkHost`，开发服务、局域网设备，
 * 在内置浏览器打开）、邮件地址。`host` 是小写主机名，邮件地址为 null。
 */
export type WebLink = { kind: "web"; url: string; reach: "public" | "local" | "mail"; host: string | null };

/**
 * 本机网页文件（`.html` / `.htm`，不带行号）：要看的是渲染结果，在所属 Session 的内置浏览器打开。`url` 是 file 地址、
 * `path` 是本机绝对路径的原生写法（只用于提示与日志）；`workspace` 是文件在工作区内时的文件浏览器退路（打不开内置浏览器
 * 的界面用它），工作区外为 null。带行号说明要看的是代码，仍是工作区路径。
 */
type PageLink = { kind: "page"; url: string; path: string; workspace: WorkspaceLink | null };

/** 同一篇 Markdown 里的位置（脚注引用与返回、标题锚点）；`id` 是已解码的目标元素 id。 */
export type AnchorLink = { kind: "anchor"; id: string };

/** 在系统文件管理器里显示的本机对象（`path` 为绝对路径）：不经链接解析，由要把文件交给系统的入口直接构造（终端完整输出）。 */
export type RevealLink = { kind: "reveal"; path: string };

/**
 * 工作区外的本机路径（`path` 为本机绝对路径的唯一写法，见 `LocalPath.text`）：文件还是文件夹不看写法（末尾带不带
 * `/` 都一样），由右侧面板的本机标签按读取结果决定显示文件还是文件夹列表。这里只做字符串换算。
 */
export type LocalPathLink = { kind: "local-path"; path: string; lines?: LineRange };

export type LinkTarget = WorkspaceLink | WebLink | PageLink | AnchorLink | FilenameSearch | RevealLink | LocalPathLink;

/**
 * 解析基准。`workspaceRoot` 为 null 时（配置页等没有工作区的界面）只认网页链接；`documentDir` 只在
 * 文档预览里给出（文件浏览器与本机标签的 Markdown 预览），相对路径按文档所在目录解析：工作区文档给相对目录，
 * `/` 开头视为工作区根；本机文档给绝对目录。
 */
export type LinkBase = { workspaceRoot: string | null; documentDir?: string };

const SCHEME = /^[a-z][a-z\d+.-]*:/i;
const LINE_FRAGMENT = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/;
const LINE_SUFFIX = /:([1-9]\d*)(?::\d+)?$/;
const PAGE_FILE = /\.html?$/i;
const HOME_PREFIX = /^~(?:$|[\\/])/;
/** 用户主目录（宿主给出）；没有宿主（浏览器开发）时不知道，`~` 路径一律不给链接。 */
const HOME_DIR = desktopHost?.homeDir ?? null;

/**
 * 把链接地址换算成可打开的目标；所有界面（对话正文、文件浏览器 Markdown、终端、工具卡片）共用这一套规则。
 *
 * - 网页只认 http(s) 与 mailto；其余协议、协议相对地址返回 null，调用方渲染为纯文本。
 * - `#…` 是同一篇 Markdown 里的位置（脚注等），在原文里滚动过去，不离开页面。
 * - 路径先按 `LocalPath` 的平台规则规范成一个本机位置，再判归属：落在工作区内（含工作区根本身，`path` 为 `""` 的目录）
 *   就是工作区路径，换种写法（`..`、`//`、`.`、大小写不敏感平台上的大小写、本机文档里经 `..` 走回工作区）都一样；
 *   工作区外的绝对路径（文件或目录）是本机路径（`LocalPathLink`）；相对路径越出工作区返回 null。
 * - 开头的 `~` 是用户主目录（与后端文件工具同一约定，见 `PathResolver`），先展开再按绝对路径判定。
 * - 本机网页文件（`.html` / `.htm` 且不带行号）：工作区内外的绝对路径都认，见 `PageLink`。
 * - 行号：规范写法是片段 `#L42` / `#L42-L60`（GitHub、VS Code 同款，也是提示词约定的写法）；同时容忍
 *   模型与编译器习惯的 `:42` / `:42:7` 后缀（列号不用）。以 `/` 结尾的是目录。
 *
 * 只做字符串换算，不检查文件是否存在——打开后由文件浏览器按实际读取结果展示。
 */
export function resolveLink(href: string, base: LinkBase): LinkTarget | null {
  const raw = href.trim();
  if (!raw || raw.startsWith("//")) return null;
  if (raw.startsWith("#")) return raw.length > 1 ? { kind: "anchor", id: decodePath(raw.slice(1)) } : null;
  if (/^(?:https?|mailto):/i.test(raw)) return webLink(raw);
  if (base.workspaceRoot === null) return null;

  const hash = raw.indexOf("#");
  let location = hash < 0 ? raw : raw.slice(0, hash);
  const fragment = LINE_FRAGMENT.exec(hash < 0 ? "" : raw.slice(hash + 1));
  let lines = fragment ? lineRange(fragment[1], fragment[2]) : undefined;
  const suffix = lines ? null : LINE_SUFFIX.exec(location);
  if (suffix) {
    location = location.slice(0, suffix.index);
    lines = lineRange(suffix[1]);
  }
  // 盘符写法只在 Windows 上是路径，别处与 `vscode:` 一样是不认的协议。
  if (SCHEME.test(location) && !LocalPath.parse(location)) return null;

  const path = expandHome(decodePath(location));
  if (path === null) return null;
  const place = PathPlace.locate(path, base);
  const workspace = place.workspaceLink(path, lines);
  if (lines || !PAGE_FILE.test(path))
    return workspace ?? (place.outside ? { kind: "local-path", path: place.outside.text, ...(lines ? { lines } : {}) } : null);
  const absolute = place.absolute;
  return absolute ? { kind: "page", url: absolute.fileUrl, path: absolute.native, workspace } : null;
}

/**
 * 一段路径文字落在哪：工作区内的相对路径（`workspace`，根本身为 `""`），以及它的本机绝对位置。归属只按规范化后的
 * 位置判一次（`LocalPath.relativeTo`），`resolveLink`、`resolvePathText`、`toWorkspacePath` 共用。
 */
class PathPlace {
  private constructor(
    private readonly root: LocalPath,
    /** 工作区相对路径；不在工作区内为 null。 */
    readonly workspace: string | null,
    /** 工作区外的绝对位置；在工作区内、或是越界的相对路径时为 null。 */
    readonly outside: LocalPath | null,
  ) {}

  /**
   * 解析基准见 `LinkBase`：
   * - 绝对路径按自身位置判归属。
   * - 没有文档目录时相对路径相对工作区根。
   * - 工作区文档（`documentDir` 是相对目录）：相对路径相对文档目录；`/` 开头而又不落在工作区内的，按仓库文档惯例
   *   指工作区根（`/docs/a.md`），所以这类文档里不会出现本机路径。
   * - 本机文档（`documentDir` 是绝对目录）：相对路径按文档所在目录拼成绝对位置，再判是否落回工作区。
   */
  static locate(path: string, base: LinkBase): PathPlace {
    const root = LocalPath.of(base.workspaceRoot!);
    const absolute = LocalPath.parse(path);
    const documentDir = base.documentDir === undefined ? null : LocalPath.parse(base.documentDir);
    const inWorkspaceDocument = base.documentDir !== undefined && documentDir === null;
    const rooted = LocalPath.startsWithSingleSeparator(path, root.platform);
    if (absolute) {
      const inside = absolute.relativeTo(root);
      if (inside !== null) return new PathPlace(root, inside, null);
      if (inWorkspaceDocument && rooted) return PathPlace.under(root, root.join(path));
      return new PathPlace(root, null, absolute);
    }
    if (rooted) return inWorkspaceDocument ? PathPlace.under(root, root.join(path)) : new PathPlace(root, null, null);
    if (documentDir) {
      const joined = documentDir.join(path);
      const inside = joined.relativeTo(root);
      return new PathPlace(root, inside, inside === null ? joined : null);
    }
    return PathPlace.under(root, root.join(base.documentDir ? `${base.documentDir}/${path}` : path));
  }

  /** 相对写法走到的位置：越出工作区的没有去处（不当成本机路径）。 */
  private static under(root: LocalPath, joined: LocalPath): PathPlace {
    return new PathPlace(root, joined.relativeTo(root), null);
  }

  /** 本机绝对位置（工作区内的按工作区根拼出）；越界的相对路径为 null。 */
  get absolute(): LocalPath | null {
    return this.workspace !== null ? this.root.join(this.workspace) : this.outside;
  }

  /** 工作区路径链接；`text` 末尾的分隔符与工作区根本身表示目录，目录不带行号。 */
  workspaceLink(text: string, lines?: LineRange): WorkspaceLink | null {
    if (this.workspace === null) return null;
    const directory = this.workspace === "" || /[\\/]$/.test(text);
    return { kind: "workspace", path: this.workspace, directory, ...(lines && !directory ? { lines } : {}) };
  }
}

/**
 * 交付记录的打开目标：文件与目录是哪一个由 `deliverableLocation` 定，这里只加网页的去向。
 * 与 `resolveLink` 同一套去向：工作区内文件进文件浏览器（`.html` 进内置浏览器）、目录在文件树里展开、网址按网页规则；
 * 工作区外的 `.html` 进内置浏览器，其余工作区外的文件与目录进本机标签。
 */
export function resolveDeliverable(deliverable: TransportDeliverable, base: LinkBase): LinkTarget | null {
  if (deliverable.type === "url") return webLink(deliverable.url);
  const location = deliverableLocation(deliverable, base);
  if (deliverable.type === "file" && PAGE_FILE.test(deliverable.absolutePath))
    return { kind: "page", url: LocalPath.of(deliverable.absolutePath).fileUrl, path: deliverable.absolutePath, workspace: location.kind === "workspace" ? location : null };
  return location;
}

/**
 * 交付的文件或目录是哪一个：交付物的打开、现读、监听、图源与右键目标都从这里取，「工作区内还是工作区外」只在这里判定。
 * 归属用后端观察到的 `workspacePath`，不按字符串猜；没有工作区的界面不认工作区路径，同一个文件按本机路径看（本机来源也读得到）。
 */
export function deliverableLocation(deliverable: Exclude<TransportDeliverable, { type: "url" }>, base: LinkBase): WorkspaceLink | LocalPathLink {
  return deliverable.workspacePath !== null && base.workspaceRoot !== null
    ? { kind: "workspace", path: deliverable.workspacePath === "." ? "" : deliverable.workspacePath, directory: deliverable.type === "directory" }
    : { kind: "local-path", path: LocalPath.of(deliverable.absolutePath).text };
}

/** 原始路径按字面处理，仅识别 :行[:列] 后缀，不进行 URL 解码。 */
export function resolvePathText(text: string, base: LinkBase): WorkspaceLink | null {
  if (base.workspaceRoot === null) return null;
  const raw = text.trim();
  const suffix = LINE_SUFFIX.exec(raw);
  const path = expandHome(suffix ? raw.slice(0, suffix.index) : raw);
  return path === null ? null : PathPlace.locate(path, base).workspaceLink(path, suffix ? lineRange(suffix[1]) : undefined);
}

/**
 * 不含 `/` 的裸文件名只有带常见源码 / 文档扩展名时才当作路径，避免把 `obj.method` 误判成文件；
 * 带 `/` 的也要求末段有扩展名，避免 `text/plain`、`/api/sessions`、包名之类被当成文件。
 */
const BARE_FILE_EXTENSIONS = new Set([
  "c", "cc", "cpp", "cs", "css", "go", "h", "hpp", "html", "java", "js", "json", "jsx", "kt", "lock",
  "md", "mdx", "mjs", "py", "rb", "rs", "scss", "sh", "sql", "swift", "toml", "ts", "tsx", "txt",
  "vue", "xml", "yaml", "yml",
]);

/** 行内代码是字面文本。裸文件名只提供查找操作，带目录路径沿用来源基准。 */
export function inlineCodeLink(text: string, base: LinkBase): WorkspaceLink | FilenameSearch | null {
  if (base.workspaceRoot === null) return null;
  const candidate = text.trim().replace(/:\d+(?::\d+)?$/, "");
  if (!candidate || candidate.includes("://") || !/^[\p{L}\p{N}_.@~%#\-/\\:]+$/u.test(candidate)) return null;
  const name = candidate.split(/[/\\]/).at(-1) ?? "";
  const extension = fileExtension(name)?.toLowerCase();
  if (!extension || (name === candidate && !BARE_FILE_EXTENSIONS.has(extension))) return null;
  const target = resolvePathText(text, base);
  if (!target) return null;
  return name === candidate ? { kind: "filename-search", query: name, lines: target.lines } : target;
}

/**
 * 工具展示数据里的文件路径（模型调用时传入的原值，按字面处理）换算成打开目标：工作区内进文件浏览器，工作区外的
 * 绝对路径（含 `~` 开头）进本机标签。不认行号后缀与网页文件：这是工具实际读写的那个文件，不是正文里的链接。
 * 越界的相对路径或不知道主目录时返回 null，调用方不提供打开入口。
 */
export function resolveToolPath(rawPath: string, workspaceRoot: string, lines?: LineRange): WorkspaceLink | LocalPathLink | null {
  const path = expandHome(rawPath.trim());
  if (!path) return null;
  const place = PathPlace.locate(path, { workspaceRoot });
  return place.workspaceLink(path, lines) ?? (place.outside ? { kind: "local-path", path: place.outside.text, ...(lines ? { lines } : {}) } : null);
}

/**
 * 把模型或工具给出的路径换算成文件浏览器使用的工作区相对路径（`/` 分隔、无前导 `./`；工作区根本身为 `""`）。
 *
 * 工具展示数据里的路径是模型调用时传入的原值，可能是相对路径，也可能是工作区内的绝对路径；归属口径同
 * `resolveLink`。指向工作区外的绝对路径、`..` 越界或空路径返回 null，调用方据此不提供打开入口。
 */
export function toWorkspacePath(workspaceRoot: string, rawPath: string): string | null {
  const path = expandHome(rawPath.trim());
  if (!path) return null;
  return PathPlace.locate(path, { workspaceRoot }).workspace;
}

/**
 * 只展开开头的 `~` 与 `~/…`、`~\\…`；`~user`、环境变量写法不展开、照常当相对路径。不知道主目录时返回 null：
 * `~` 路径绝不是工作区相对路径，宁可不给链接也不拼到工作区下（曾因此误报「工作区里没有」）。
 */
function expandHome(path: string): string | null {
  if (!HOME_PREFIX.test(path)) return path;
  return HOME_DIR === null ? null : `${HOME_DIR.replace(/[\\/]+$/, "")}/${path.slice(2)}`;
}

/**
 * 数字串换成行范围（倒序取起点）；行号超出安全整数时不带位置（undefined）。行号是这里由文本变成数字的：
 * `Number` 换不准的大数写回时成了 `1e+22`，`<ref lines>` 不再合法、整个引用退化成普通文本，所以在这一处挡下，
 * 下游（引用、摘录位置、打开到行）都只拿到可写回的行号。胶囊上的行号读回来也经这里（`refLineRange`）。
 */
export function lineRange(start: string, end?: string): LineRange | undefined {
  const first = Number(start);
  const last = end ? Number(end) : first;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return undefined;
  return { start: first, end: Math.max(first, last) };
}

/** 仅 URL 地址调用；原始路径不得经过百分号解码。 */
function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

function webLink(url: string): WebLink | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol === "mailto:") return { kind: "web", url, reach: "mail", host: null };
  const host = parsed.hostname.toLowerCase();
  return { kind: "web", url, reach: isLocalNetworkHost(host) ? "local" : "public", host };
}
