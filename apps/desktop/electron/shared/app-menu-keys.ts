import type { HostPlatform } from "./host-platform";

/**
 * 宿主应用菜单的条目与快捷键、以及应用快捷键不能用的保留键：宿主装菜单（`electron/main/app-menu.ts`）与渲染侧快捷键
 * 登记表的守卫测试共读这一份，菜单改了键，登记表的保留键跟着变，不再手抄。条目按平台分写（`HostPlatform.pick`）；
 * 系统占用的键与有没有菜单助记键是操作系统事实，取自 `HostPlatform`。
 *
 * 菜单快捷键在整个窗口生效，焦点在哪个网页里都可能触发（各平台先给页面还是先给菜单不尽相同），应用快捷键
 * 与它同键时两边互相抢，所以登记表里任何作用范围都不能用这些键。键位写法与登记表相同（`mod` = macOS ⌘ /
 * 其他平台 Ctrl，键名是 `KeyboardEvent.code` 去前缀的小写），装菜单时经 `key-names.ts` 的 `electronAccelerator`
 * 换成 Electron 的写法。条目与键位沿用 Electron 各菜单角色的默认值，写明了就是有意的选择：例如 Windows 的
 * 「退出」没有快捷键（Alt+F4 由系统关窗口）；唯一不同的是开发期的「放大」用 ⌘= / Ctrl+=（不按 Shift，与
 * 浏览器一致），Electron 默认是 ⌘+。
 */

export type MenuKeyItem = { role: MenuItemRole; keys?: string } | { separator: true } | { label: string; submenu: MenuKeyItem[] };

/** 这里用到的 Electron 菜单角色（`MenuItemConstructorOptions["role"]` 的子集；shared 不依赖 electron 类型）。 */
export type MenuItemRole =
  | "about" | "services" | "hide" | "hideOthers" | "unhide" | "quit"
  | "undo" | "redo" | "cut" | "copy" | "paste" | "pasteAndMatchStyle" | "delete" | "selectAll"
  | "startSpeaking" | "stopSpeaking"
  | "reload" | "forceReload" | "toggleDevTools" | "resetZoom" | "zoomIn" | "zoomOut" | "togglefullscreen"
  | "minimize" | "zoom" | "front" | "close";

export type AppMenuKeys = {
  /** macOS 的应用菜单；其他平台是「文件」菜单。 */
  app: MenuKeyItem[];
  edit: MenuKeyItem[];
  /** 刷新、缩放、开发者工具：只在开发时装（理由见 `app-menu.ts`）。 */
  view: MenuKeyItem[];
  window: MenuKeyItem[];
};

const separator = { separator: true } as const;

export function appMenuKeys(platform: HostPlatform): AppMenuKeys {
  return {
    app: platform.pick<MenuKeyItem[]>({
      mac: [
        { role: "about" }, separator, { role: "services" }, separator,
        { role: "hide", keys: "mod+h" }, { role: "hideOthers", keys: "mod+alt+h" }, { role: "unhide" }, separator,
        { role: "quit", keys: "mod+q" },
      ],
      other: [{ role: "quit" }],
      linux: [{ role: "quit", keys: "mod+q" }],
    }),
    edit: [
      { role: "undo", keys: "mod+z" },
      { role: "redo", keys: platform.pick({ mac: "mod+shift+z", other: "ctrl+y", linux: "mod+shift+z" }) },
      separator,
      { role: "cut", keys: "mod+x" },
      { role: "copy", keys: "mod+c" },
      { role: "paste", keys: "mod+v" },
      ...platform.pick<MenuKeyItem[]>({ mac: [{ role: "pasteAndMatchStyle", keys: "mod+alt+shift+v" }], other: [] }),
      { role: "delete" },
      ...platform.pick<MenuKeyItem[]>({ mac: [], other: [separator] }),
      { role: "selectAll", keys: "mod+a" },
      ...platform.pick<MenuKeyItem[]>({
        mac: [separator, { label: "Speech", submenu: [{ role: "startSpeaking" }, { role: "stopSpeaking" }] }],
        other: [],
      }),
    ],
    view: [
      { role: "reload", keys: "mod+r" },
      { role: "forceReload", keys: "mod+shift+r" },
      { role: "toggleDevTools", keys: platform.pick({ mac: "mod+alt+i", other: "ctrl+shift+i" }) },
      separator,
      { role: "resetZoom", keys: "mod+0" },
      { role: "zoomIn", keys: "mod+equal" },
      { role: "zoomOut", keys: "mod+minus" },
      separator,
      { role: "togglefullscreen", keys: platform.pick({ mac: "ctrl+meta+f", other: "f11" }) },
    ],
    window: platform.pick<MenuKeyItem[]>({
      mac: [{ role: "minimize", keys: "mod+m" }, { role: "zoom" }, separator, { role: "front" }],
      other: [{ role: "minimize", keys: "mod+m" }, { role: "close", keys: "mod+w" }],
    }),
  };
}

/** 菜单栏标题（File / Edit / View / Window）的助记键：有助记键的平台上 Alt+首字母会打开菜单。 */
const MENU_MNEMONIC_KEYS = ["alt+f", "alt+e", "alt+v", "alt+w"] as const;

function menuItemKeys(items: MenuKeyItem[]): string[] {
  return items.flatMap((item) => "submenu" in item ? menuItemKeys(item.submenu) : "role" in item && item.keys ? [item.keys] : []);
}

/**
 * 应用快捷键不能用的键（键位写法，含 `mod`）：开发期菜单也算，开发时同样不能冲突。编辑菜单不在其中：
 * 复制、粘贴、全选是文字编辑键，先交给页面处理，控件可以有意接管（终端的复制、模型选择器的全选），见 `editingKeys`。
 */
export function reservedKeys(platform: HostPlatform): string[] {
  const menu = appMenuKeys(platform);
  return [
    ...menuItemKeys([...menu.app, ...menu.view, ...menu.window]),
    ...(platform.menuMnemonics ? MENU_MNEMONIC_KEYS : []),
    ...platform.systemKeys,
  ];
}

/** 文字编辑键（编辑菜单的快捷键）：全局快捷键不能占，控件内可以有意接管。 */
export function editingKeys(platform: HostPlatform): string[] {
  return menuItemKeys(appMenuKeys(platform).edit);
}
