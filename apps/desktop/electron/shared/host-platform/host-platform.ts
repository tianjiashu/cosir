import type { HostPlatformId } from "../host-contract";
import PLATFORM_FACTS from "./platform-facts.json";

/** 主窗口标题栏形态：宿主按它配窗口（`electron/main/window.ts`），渲染进程按它让出左右安全区（`globals.css`）。 */
export type TitleBar = "mac-overlay" | "windows-overlay" | "native";

/** 按平台分写的表取哪一列：macOS、Windows（`other`）、Linux（没写 `linux` 时沿用 `other`）。 */
export type PlatformVariant = "mac" | "other" | "linux";
export type PlatformVariants<T> = { mac: T; other: T; linux?: T };

/**
 * 能把本机文件交给系统的哪些能力。「用系统应用打开」与「在文件夹中显示」各平台都有，不在这里。
 * - 快速查看：Electron 的 `previewFile` 只有 macOS 实现。
 * - 系统缩略图：`nativeImage.createThumbnailFromPath` 只支持 macOS 与 Windows。
 * - 复制文件本身进剪贴板：Electron 的 `text/uri-list` 剪贴板项由 Chromium 换成各平台的「已复制文件」格式（macOS
 *   `NSFilenamesPboardType`、Windows `CF_HDROP`、Linux `text/uri-list`），三平台都有。
 */
export type FileCapabilities = { quickLook: boolean; thumbnail: boolean; copyFiles: boolean };

/**
 * macOS 原生红绿灯：宿主按 `x` / `y` 摆放（`trafficLightPosition`），页面按 `x + width` 让出左侧安全区（`src/main.tsx`
 * 写入、`globals.css` 消费）。`width` 是三颗按钮从最左到最右的系统尺寸（12px 按钮、相距 20px）。
 */
export type TrafficLights = { x: number; y: number; width: number };

/** 读哪些修饰键状态：键盘与鼠标事件都有。 */
type ModifierState = { metaKey: boolean; ctrlKey: boolean };

/**
 * 宿主运行的操作系统：全仓「按平台不同」的事实只在这一族类里，三个进程（main、preload、渲染）共用。
 *
 * 只装操作系统事实（路径语法、大小写、修饰键、标题栏形态、系统能力、进程模型……），不装业务规则：
 * 快捷键登记表、菜单条目、`LocalPath`、打开可运行文件的确认流程都留在各自领域，按这里的事实取值。
 * 业务代码不再比较平台名字符串，所以没有「两处各判一次、口径不一」（`tests/unit/platform-detection-guard.test.ts` 守着）。
 *
 * 每个平台一个单例：`HostPlatform.of(id)` 取，未知平台（freebsd 等）归 Linux——它们同样是 POSIX、没有
 * macOS / Windows 的系统能力，按 Linux 处理最接近。当前平台的入口每进程一处：main 的 `electron/main/host-platform.ts`、
 * preload 只取 `id` 交给页面、渲染进程的 `lib/host-platform/current-platform.ts`。
 *
 * 本模块三个进程都打包，不读 `process` / `navigator`、不引 node 与 electron；平台来自调用方传入的 id。
 * 必须从目录入口 `electron/shared/host-platform` 导入：各平台类在那里装配（见 `index.ts`）。
 */
export abstract class HostPlatform {
  private static readonly enrolled = new Map<string, HostPlatform>();

  /** 各平台类定义时登记自己的单例；装配顺序见 `index.ts`。 */
  protected static enroll<T extends HostPlatform>(platform: T): T {
    HostPlatform.enrolled.set(platform.id, platform);
    return platform;
  }

  /** 按 `process.platform` 写法的 id 取平台；未知平台归 Linux。 */
  static of(id: string): HostPlatform {
    const platform = HostPlatform.enrolled.get(id) ?? HostPlatform.enrolled.get("linux");
    if (!platform) throw new Error("平台实现未装配：从 electron/shared/host-platform 目录入口导入 HostPlatform");
    return platform;
  }

  abstract readonly id: HostPlatformId;

  // ---- 路径 ----
  /**
   * 路径语法。`posix` 只认 `/` 开头的绝对路径，`\` 是普通文件名字符；`windows` 认盘符、UNC 与 `\\?\` / `\\.\`
   * 命名空间前缀，`/` 与 `\` 等价，只以一个分隔符开头的路径指「当前驱动器」、不是确定的位置。规则的实现在 `LocalPath`。
   */
  abstract readonly pathSyntax: "posix" | "windows";
  /** 默认文件系统是否区分大小写：Windows 与 macOS 不区分，Linux 区分。跨语言事实，见 `platform-facts.json`。 */
  get pathCaseSensitive(): boolean {
    return PLATFORM_FACTS.platforms[this.id].pathCaseSensitive;
  }

  // ---- 键盘 ----
  /** 主修饰键（快捷键写法里的 `mod`）：macOS ⌘，其他平台 Ctrl。 */
  abstract readonly primaryModifier: "meta" | "ctrl";

  /**
   * 事件是否按着主修饰键（点选列表时「切换这一项」、⌘ / Ctrl 点击）：只认本平台那一个。macOS 上 Ctrl+点击是右键，
   * 不能当成切换；全仓不再手写 `metaKey || ctrlKey`（`tests/unit/platform-detection-guard.test.ts` 守着）。
   */
  primaryModifierHeld(event: ModifierState): boolean {
    return this.primaryModifier === "meta" ? event.metaKey : event.ctrlKey;
  }
  /** 按平台分写的表（快捷键、按键文案、菜单）取哪一列。 */
  abstract readonly variant: PlatformVariant;
  /** 组合键展示的连接符：macOS 紧挨着写（「⌘⇧B」），其他平台用「+」（「Ctrl+Shift+B」）。 */
  abstract readonly shortcutJoiner: "" | "+";
  /** 系统与桌面环境占用、应用拿不到或不该抢的按键（键位写法）；应用菜单自己的键在 `app-menu-keys.ts`。 */
  abstract readonly systemKeys: readonly string[];
  /** 菜单栏标题带助记键（Alt+首字母打开菜单）：Windows 与 Linux 有，macOS 没有。 */
  abstract readonly menuMnemonics: boolean;

  // ---- 窗口 ----
  abstract readonly titleBar: TitleBar;
  /** 原生红绿灯的摆放；只有 `titleBar` 为 `mac-overlay` 的平台有。 */
  abstract readonly trafficLights: TrafficLights | null;
  /** 有 Dock：应用图标由 Dock 显示，窗口没有自己的图标（只有 macOS）。 */
  abstract readonly hasDock: boolean;
  /** 托盘图标用模板图（跟随系统明暗自动着色，macOS 菜单栏）。 */
  abstract readonly trayTemplateImage: boolean;

  // ---- 文件 ----
  abstract readonly fileCapabilities: FileCapabilities;
  /**
   * 复制文件时剪贴板上另写一份 `x-special/gnome-copied-files`：GNOME 系文件管理器（Nautilus 及其派生）粘贴只认它，
   * 不认 Chromium 写的 `text/uri-list`。只有 Linux 桌面需要；其他平台写了只是多一个没人读的私有格式。
   */
  abstract readonly gnomeCopiedFiles: boolean;
  /**
   * 系统文件管理器给人看的名字（「在 X 中显示」）：macOS 的访达（中文系统里 Finder 的名字，与系统菜单「在访达中显示」一致）、Windows 的资源管理器；Linux 桌面环境各异、
   * 没有统一的名字，为 null（文案退回「在文件夹中显示」）。
   */
  abstract readonly fileManagerName: string | null;
  /**
   * 交给系统「打开」就会运行的后缀（小写，含点）：程序与安装包、脚本、指向程序的快捷方式，以及会装成系统组件的捆绑包。
   * 宁多勿漏：多列一项只是多一次确认。
   */
  abstract readonly launchableExtensions: ReadonlySet<string>;
  /**
   * 无后缀、带执行权限的文件会被系统运行（访达双击在终端里运行，Linux 文件管理器可能直接执行）。Windows 没有执行权限位。
   */
  abstract readonly runsExecutableWithoutExtension: boolean;

  // ---- 进程 ----
  /** 交互终端由 ConPTY 承载（xterm 需按它调整重排）。 */
  abstract readonly conPty: boolean;
  /** 可执行文件的后缀。跨语言事实，见 `platform-facts.json`。 */
  get executableSuffix(): string {
    return PLATFORM_FACTS.platforms[this.id].executableSuffix;
  }
  /**
   * 子进程树怎么整体结束：POSIX 让子进程当进程组长、对整组发信号；Windows 由 Node 放进随宿主结束的 Job Object，
   * 强杀用 `taskkill /T`。
   */
  abstract readonly processTree: "process-group" | "job-object";
  /** 系统级数据根放在哪：macOS 与 Windows 是用户主目录，其他平台是 Electron 的应用数据目录。 */
  abstract readonly dataRoot: "home" | "appData";
  /**
   * 宿主可执行文件所在程序包的根比可执行文件高几级：macOS 是 `.app`（`Contents/MacOS/<name>` 往上三级），其他平台是所在目录。
   * 构建脚本也要，见 `platform-facts.json`。
   */
  get appBundleDepth(): number {
    return PLATFORM_FACTS.platforms[this.id].appBundleDepth;
  }

  /** 从按平台分写的表里取本平台那一列；Linux 没写时沿用 `other`。 */
  pick<T>(variants: PlatformVariants<T>): T {
    return Object.hasOwn(variants, this.variant) ? (variants[this.variant] as T) : variants.other;
  }
}
