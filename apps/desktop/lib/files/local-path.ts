import type { HostPlatform } from "@/electron/shared/host-platform";
import { currentPlatform } from "@/lib/host-platform/current-platform";

/** 盘符绝对路径：`C:\…` / `C:/…`（只有 `C:` 是驱动器上的当前目录，不算绝对路径）。 */
const DRIVE = /^([A-Za-z]):[\\/]/;
/** Win32 命名空间前缀 `\\?\`、`\\.\`（及其 `/` 写法）：剥掉后才是真正的路径。 */
const NAMESPACE_PREFIX = /^[\\/]{2}[?.][\\/]/;
/** `\\?\UNC\server\share\…` 里的 `UNC\`。 */
const NAMESPACE_UNC = /^UNC[\\/]/i;
const REGEX_SPECIAL = /[.*+?^${}()|[\]\\]/g;

/**
 * 一个本机绝对路径：「同一个本机位置怎么认」的唯一口径。链接解析、工作区归属、本机文件夹标签挑根、文件浏览器的
 * 上级与名字、交给系统的原生写法都经这里，不在别处手写分隔符、大小写或盘符规则。
 *
 * 规则按平台的路径语法与大小写事实定（`HostPlatform.pathSyntax` / `pathCaseSensitive`；缺省取当前平台，测试显式传入）：
 * - 什么算绝对路径：POSIX 只认 `/` 开头，`\` 是普通文件名字符、盘符写法不是绝对路径；Windows 认盘符（`C:\`）、
 *   UNC（`\\server\share`）与命名空间前缀 `\\?\` / `\\.\`（剥掉后按盘符或 `UNC\` 再认），`/` 与 `\` 等价。
 *   开头不带盘符的 `\x` 在 Windows 上指「当前驱动器」，不是确定的位置，不算绝对路径。
 * - 唯一写法（`text`）：分隔符恒为 `/`，盘符大写，UNC 根写作 `//server/share`（与后端本机文件接口的 `as_posix()` 一致），
 *   合并 `.`、`..` 与多余分隔符，`..` 截在根上。本机标签的根与当前文件、链接的 `local-path` 都存这个写法。
 * - 比较：默认文件系统不分大小写的平台（Windows、macOS）比较时整段折成小写，其余精确比较。只影响「是不是同一个位置」，
 *   写法保留来源的大小写。
 *
 * `~` 不在这里展开：它是链接文本的约定（与后端文件工具同一约定），由 `lib/links/resolve-link` 在解析前展开。
 * 只做字符串换算，不碰文件系统（符号链接、实际大小写由后端读取时决定）。
 */
export class LocalPath {
  private constructor(
    /** 文件系统根的唯一写法：`/`、`C:/`、`//server/share`。 */
    private readonly rootText: string,
    private readonly segments: readonly string[],
    readonly platform: HostPlatform,
  ) {}

  /** 把一段文字认成本机绝对路径；不是绝对路径（相对路径、别的平台的写法）返回 null，由调用方决定当相对路径还是不认。 */
  static parse(raw: string, platform: HostPlatform = currentPlatform()): LocalPath | null {
    if (platform.pathSyntax === "posix") {
      if (!raw.startsWith("/")) return null;
      return new LocalPath("/", LocalPath.normalize([], raw.split("/")), platform);
    }
    let text = raw;
    if (NAMESPACE_PREFIX.test(text)) {
      text = text.slice(4);
      if (NAMESPACE_UNC.test(text)) text = `\\\\${text.slice(4)}`;
    }
    const drive = DRIVE.exec(text);
    if (drive) return new LocalPath(`${drive[1].toUpperCase()}:/`, LocalPath.normalize([], text.slice(2).split(/[\\/]/)), platform);
    if (!/^[\\/]{2}/.test(text)) return null;
    const [server, share, ...rest] = text.slice(2).split(/[\\/]/);
    if (!server || !share || server === "?" || server === ".") return null;
    return new LocalPath(`//${server}/${share}`, LocalPath.normalize([], rest), platform);
  }

  /** 已知是绝对路径的文字（规范写法的存储值、后端给出的绝对路径）；不是绝对路径即违反来源契约，直接抛错。 */
  static of(text: string, platform: HostPlatform = currentPlatform()): LocalPath {
    const path = LocalPath.parse(text, platform);
    if (!path) throw new Error(`不是本机绝对路径：${text}`);
    return path;
  }

  /** 唯一写法（见类说明）。 */
  get text(): string {
    if (!this.segments.length) return this.rootText;
    return `${this.rootText.endsWith("/") ? this.rootText : `${this.rootText}/`}${this.segments.join("/")}`;
  }

  /** 平台原生写法：交给系统（在文件夹中显示、复制绝对路径）与给用户看的地方用；Windows 分隔符为 `\`。 */
  get native(): string {
    return this.platform.pathSyntax === "windows" ? this.text.replaceAll("/", "\\") : this.text;
  }

  /** file 地址：百分号编码交给 URL（空格、中文、`#`、`?`）；盘符路径补前导 `/`，UNC 的服务器是主机名。 */
  get fileUrl(): string {
    const url = new URL("file:///");
    if (this.rootText.startsWith("//")) {
      const [server, share] = this.rootText.slice(2).split("/");
      url.hostname = server;
      url.pathname = `/${[share, ...this.segments].join("/")}`;
    } else {
      url.pathname = this.text.startsWith("/") ? this.text : `/${this.text}`;
    }
    return url.href;
  }

  /** 最后一段的名字；文件系统根没有名字，就是它自己的写法（`/`、`C:/`、`//server/share`）。 */
  get name(): string {
    return this.segments.at(-1) ?? this.rootText;
  }

  /** 所在文件系统的根。 */
  get filesystemRoot(): LocalPath {
    return new LocalPath(this.rootText, [], this.platform);
  }

  get isFilesystemRoot(): boolean {
    return this.segments.length === 0;
  }

  /** 离文件系统根的段数：同一根下谁更深（挑包含它的最深的标签根）。 */
  get depth(): number {
    return this.segments.length;
  }

  /** 上一级；根的上一级还是根。 */
  parent(): LocalPath {
    return new LocalPath(this.rootText, this.segments.slice(0, -1), this.platform);
  }

  /**
   * 在这里之下按相对写法走到的位置：`.`、`..` 与多余分隔符照常合并，`..` 截在文件系统根上（越出这个目录由
   * `relativeTo` 判出）。分隔符按平台：Windows 上 `/` 与 `\` 都算。
   */
  join(relative: string): LocalPath {
    const parts = relative.split(LocalPath.separators(this.platform));
    return new LocalPath(this.rootText, LocalPath.normalize(this.segments, parts), this.platform);
  }

  /** `other` 在这里之下（含这里本身）。 */
  contains(other: LocalPath): boolean {
    return other.relativeTo(this) !== null;
  }

  /**
   * 相对 `root` 的路径（段之间用 `/`，写法保留自己的大小写）；就是 `root` 本身为 `""`，不在 `root` 之下为 null。
   * 按段比较而不是按字符串前缀：`/repo` 不包含 `/repository`。
   */
  relativeTo(root: LocalPath): string | null {
    if (this.fold(this.rootText) !== this.fold(root.rootText) || this.segments.length < root.segments.length) return null;
    const inside = root.segments.every((segment, index) => this.fold(segment) === this.fold(this.segments[index]));
    return inside ? this.segments.slice(root.segments.length).join("/") : null;
  }

  /**
   * 这个位置在纯文本里各种写法的匹配式（正则源码）：Windows 上 `/` 与 `\` 都算分隔符、UNC 根两种写法都认，POSIX 只认 `/`。
   * 大小写不敏感的平台要带 `regexFlags` 里的 `i` 使用。终端这类纯文本界面据此找出路径的起点（根目录可能含空格，
   * 通用的「绝对路径形态」认不全）。
   */
  textPattern(): string {
    const separator = LocalPath.separators(this.platform).source;
    const escape = (segment: string) => segment.replace(REGEX_SPECIAL, "\\$&");
    const root = this.rootText.startsWith("//")
      ? `${separator}{2}${this.rootText.slice(2).split("/").map(escape).join(separator)}`
      : this.rootText === "/" ? "" : escape(this.rootText.slice(0, -1));
    return `${root}${this.segments.map((segment) => `${separator}${escape(segment)}`).join("")}` || "/";
  }

  /** 与 `textPattern` 配套的正则标志：按平台的大小写规则。 */
  get regexFlags(): "i" | "" {
    return this.caseInsensitive ? "i" : "";
  }

  private get caseInsensitive(): boolean {
    return !this.platform.pathCaseSensitive;
  }

  /**
   * 只以一个分隔符开头（`/docs/a.md`）：POSIX 上就是绝对路径；Windows 上不带盘符、指「当前驱动器」，不是确定的位置，
   * 而两个分隔符开头是 UNC。链接解析据此认出仓库文档里「从工作区根写起」的惯例。
   */
  static startsWithSingleSeparator(raw: string, platform: HostPlatform = currentPlatform()): boolean {
    return platform.pathSyntax === "windows" ? /^[\\/](?![\\/])/.test(raw) : raw.startsWith("/");
  }

  /** 分隔符：Windows 上 `/` 与 `\` 等价，POSIX 只认 `/`。 */
  private static separators(platform: HostPlatform): RegExp {
    return platform.pathSyntax === "windows" ? /[\\/]/ : /\//;
  }

  private fold(text: string): string {
    return this.caseInsensitive ? text.toLowerCase() : text;
  }

  private static normalize(base: readonly string[], parts: readonly string[]): string[] {
    const segments = [...base];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") segments.pop();
      else segments.push(part);
    }
    return segments;
  }
}
