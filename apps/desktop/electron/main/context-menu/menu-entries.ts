import { Menu, type BaseWindow } from "electron";

/**
 * 原生右键菜单的条目：先由纯函数按右键处的事实（`ContextMenuParams` 的子集）算出条目，再由 `popupMenu` 交给 Electron。
 * 分两步是为了单测——条目规则（出哪些、何时置灰）不需要真实窗口就能验证。`action` 是条目的语义标识，点击时交回调用方。
 */
export type MenuEntry<A extends string> = { kind: "item"; action: A; label: string; enabled: boolean } | { kind: "separator" };

/** 编辑命令：`webContents` 上同名的方法执行它（作用于右键处所在的框架与焦点）。 */
export type EditCommand = "undo" | "redo" | "cut" | "copy" | "paste" | "selectAll";

/** 右键处是否可编辑、有无选中文字、各编辑命令此刻能否执行（Chromium 给的 `editFlags`）。 */
export type EditContext = {
  isEditable: boolean;
  selectionText: string;
  editFlags: Pick<Electron.EditFlags, "canUndo" | "canRedo" | "canCut" | "canCopy" | "canPaste" | "canSelectAll">;
};

const EDIT_LABELS: Record<EditCommand, string> = { undo: "撤销", redo: "重做", cut: "剪切", copy: "复制", paste: "粘贴", selectAll: "全选" };
const EDIT_FLAG: Record<EditCommand, keyof EditContext["editFlags"]> = {
  undo: "canUndo", redo: "canRedo", cut: "canCut", copy: "canCopy", paste: "canPaste", selectAll: "canSelectAll",
};

/** 一组编辑命令的条目，按 `editFlags` 置灰；`blocked` 为真时全部置灰（调用方另有不能执行的原因）。 */
export function editEntries(commands: readonly EditCommand[], context: EditContext, blocked = false): MenuEntry<EditCommand>[] {
  return commands.map((command) => ({ kind: "item", action: command, label: EDIT_LABELS[command], enabled: !blocked && context.editFlags[EDIT_FLAG[command]] }));
}

/** 有内容的组之间放一条分隔线；空组跳过，不出现首尾或连续的分隔线。 */
export function joinGroups<A extends string>(groups: readonly MenuEntry<A>[][]): MenuEntry<A>[] {
  return groups.filter((group) => group.length > 0).flatMap((group, index) => (index === 0 ? group : [{ kind: "separator" as const }, ...group]));
}

/** 在光标处弹出菜单；没有条目时不弹。点击交回条目的 `action`。 */
export function popupMenu<A extends string>(entries: readonly MenuEntry<A>[], window: BaseWindow | undefined, run: (action: A) => void): void {
  if (entries.length === 0) return;
  const menu = Menu.buildFromTemplate(entries.map((entry) => (entry.kind === "separator"
    ? { type: "separator" as const }
    : { label: entry.label, enabled: entry.enabled, click: () => run(entry.action) })));
  menu.popup({ window });
}
