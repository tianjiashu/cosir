import type { HostPlatform, PlatformVariants } from "./host-platform";

/**
 * 按键词汇的唯一事实源：键位写法里每个部件（修饰键与主键）在四处的写法——界面展示、CodeMirror 键名、Electron
 * accelerator、Playwright 按键名。快捷键登记表（`lib/keyboard/shortcuts.ts`）、编辑器键位（`components/code-editor/editor-keymap.ts`）、
 * 宿主菜单（`app-menu-keys.ts`）与 E2E 按键（`tests/e2e/app-keys.ts`）都只经这里转换；不认识的部件直接抛错，不原样放行——放行的键在编辑器或菜单里
 * 永远不会触发，又没有任何报错。
 *
 * 主键名是 `KeyboardEvent.code` 去掉 Key / Digit 前缀后的小写（按物理键位，与登记表的匹配一致）。
 * 修饰键：`mod` 是 macOS ⌘ / 其他平台 Ctrl，只在登记表的写法里出现，转换前由调用方换成 `meta` / `ctrl`
 * （Electron 例外，它有自己的 `CommandOrControl`）。
 */

type KeyName = {
  /** 展示文字；只给一份时各平台相同。 */
  label: string | PlatformVariants<string>;
  codeMirror: string;
  electron: string;
  /** Playwright `keyboard.press` 的键名：主键按物理键位（`KeyboardEvent.code`），与登记表的匹配一致。 */
  playwright: string;
};

const MODIFIERS: Record<string, KeyName> = {
  mod: { label: { mac: "⌘", other: "Ctrl" }, codeMirror: "Mod", electron: "CommandOrControl", playwright: "ControlOrMeta" },
  meta: { label: { mac: "⌘", other: "Win", linux: "Super" }, codeMirror: "Meta", electron: "Super", playwright: "Meta" },
  ctrl: { label: { mac: "⌃", other: "Ctrl" }, codeMirror: "Ctrl", electron: "Control", playwright: "Control" },
  alt: { label: { mac: "⌥", other: "Alt" }, codeMirror: "Alt", electron: "Alt", playwright: "Alt" },
  shift: { label: { mac: "⇧", other: "Shift" }, codeMirror: "Shift", electron: "Shift", playwright: "Shift" },
};

const NAMED_KEYS: Record<string, KeyName> = {
  enter: { label: "↵", codeMirror: "Enter", electron: "Return", playwright: "Enter" },
  escape: { label: "Esc", codeMirror: "Escape", electron: "Escape", playwright: "Escape" },
  space: { label: "Space", codeMirror: "Space", electron: "Space", playwright: "Space" },
  tab: { label: "Tab", codeMirror: "Tab", electron: "Tab", playwright: "Tab" },
  backspace: { label: { mac: "⌫", other: "Backspace" }, codeMirror: "Backspace", electron: "Backspace", playwright: "Backspace" },
  delete: { label: { mac: "⌦", other: "Delete" }, codeMirror: "Delete", electron: "Delete", playwright: "Delete" },
  home: { label: "Home", codeMirror: "Home", electron: "Home", playwright: "Home" },
  end: { label: "End", codeMirror: "End", electron: "End", playwright: "End" },
  pageup: { label: "PageUp", codeMirror: "PageUp", electron: "PageUp", playwright: "PageUp" },
  pagedown: { label: "PageDown", codeMirror: "PageDown", electron: "PageDown", playwright: "PageDown" },
  arrowup: { label: "↑", codeMirror: "ArrowUp", electron: "Up", playwright: "ArrowUp" },
  arrowdown: { label: "↓", codeMirror: "ArrowDown", electron: "Down", playwright: "ArrowDown" },
  arrowleft: { label: "←", codeMirror: "ArrowLeft", electron: "Left", playwright: "ArrowLeft" },
  arrowright: { label: "→", codeMirror: "ArrowRight", electron: "Right", playwright: "ArrowRight" },
  backquote: { label: "`", codeMirror: "`", electron: "`", playwright: "Backquote" },
  minus: { label: "-", codeMirror: "-", electron: "-", playwright: "Minus" },
  equal: { label: "=", codeMirror: "=", electron: "=", playwright: "Equal" },
  bracketleft: { label: "[", codeMirror: "[", electron: "[", playwright: "BracketLeft" },
  bracketright: { label: "]", codeMirror: "]", electron: "]", playwright: "BracketRight" },
  backslash: { label: "\\", codeMirror: "\\", electron: "\\", playwright: "Backslash" },
  semicolon: { label: ";", codeMirror: ";", electron: ";", playwright: "Semicolon" },
  quote: { label: "'", codeMirror: "'", electron: "'", playwright: "Quote" },
  comma: { label: ",", codeMirror: ",", electron: ",", playwright: "Comma" },
  period: { label: ".", codeMirror: ".", electron: ".", playwright: "Period" },
  slash: { label: "/", codeMirror: "/", electron: "/", playwright: "Slash" },
};

function keyName(part: string): KeyName {
  const known = MODIFIERS[part] ?? NAMED_KEYS[part];
  if (known) return known;
  if (/^[a-z]$/.test(part)) return { label: part.toUpperCase(), codeMirror: part, electron: part.toUpperCase(), playwright: `Key${part.toUpperCase()}` };
  if (/^[0-9]$/.test(part)) return { label: part, codeMirror: part, electron: part, playwright: `Digit${part}` };
  if (/^f([1-9]|1[0-9]|2[0-4])$/.test(part)) {
    return { label: part.toUpperCase(), codeMirror: part.toUpperCase(), electron: part.toUpperCase(), playwright: part.toUpperCase() };
  }
  throw new Error(`未登记的按键部件「${part}」：先加进 electron/shared/key-names.ts`);
}

export function isModifier(part: string): boolean {
  return part in MODIFIERS;
}

export function keyLabel(part: string, platform: HostPlatform): string {
  const { label } = keyName(part);
  return typeof label === "string" ? label : platform.pick(label);
}

/** 具体键位（`ctrl+shift+bracketleft`）→ CodeMirror 键名（`Ctrl-Shift-[`）。 */
export function codeMirrorKey(keys: string): string {
  return keys.split("+").map((part) => keyName(part).codeMirror).join("-");
}

/** 键位写法（可含 `mod`）→ Electron accelerator（`mod+shift+z` → `CommandOrControl+Shift+Z`）。 */
export function electronAccelerator(keys: string): string {
  return keys.split("+").map((part) => keyName(part).electron).join("+");
}

/**
 * 键位写法 → Playwright `keyboard.press` 组合（`mod+shift+z` → macOS `Meta+Shift+KeyZ`）。
 * - 传入平台：`mod` 按它换成具体修饰键。应用自己的按键规则（快捷键登记表）按应用认定的平台走，E2E 的宿主替身可以扮成
 *   跑测试的机器以外的平台，所以不能交给 Playwright 判断。
 * - 不传平台：`mod` 写成 Playwright 的 `ControlOrMeta`，按浏览器所在系统解释。只给第三方编辑器自己的文字编辑键
 *   （撤销、全选、文档末尾）用：ProseMirror、CodeMirror 按 `navigator` 判断 `Mod`，与浏览器所在系统一致。
 */
export function playwrightKeys(keys: string, platform?: HostPlatform): string {
  return keys.split("+").map((part) => keyName(part === "mod" && platform ? platform.primaryModifier : part).playwright).join("+");
}
