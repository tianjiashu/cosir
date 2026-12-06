import { isImeComposing } from "@/lib/keyboard/ime";
import { matchesShortcut } from "@/lib/keyboard/shortcuts";

export type ComposerEnterKeyEvent = {
  key: string;
  code: string;
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  defaultPrevented: boolean;
  nativeEvent: { isComposing: boolean; keyCode: number };
};

/**
 * 一次提交要的并入方式：`send` 是默认发送（运行中即插话，下一步就看到），`queue` 是排到当前运行之后。
 * 只是用户意图，最终并入时机由后端结合 Session 阶段判定（空闲、等回答时排队也立即处理）。
 */
export type ComposerSubmitIntent = "send" | "queue";

/**
 * 一次 Enter 的归宿：两种提交意图之外，`newline` 插入软换行，`newline-hint` 是「这次八成是想换行但键按错了」
 * （提示正确的键，不换行也不提交），`ignore` 吃掉这次按键、什么都不做。
 */
export type ComposerEnterAction = ComposerSubmitIntent | "newline" | "newline-hint" | "ignore";

/** 未捕获用户选区时从文档末尾插入；捕获后沿用编辑器当前选区锚点。 */
export function resolveComposerInsertionPosition(
  hasCapturedSelection: boolean,
  selectionAnchor: number,
  documentContentSize: number,
): number {
  return hasCapturedSelection ? selectionAnchor : Math.max(0, documentContentSize - 1);
}

/**
 * Enter 的全部归宿只在这里判定：Enter 发送；⌘Enter（其他平台 Ctrl+Enter，快捷键 `queueMessage`）加入
 * 队列；⌥Enter（其他平台 Alt+Enter，同一个物理键，所以不分平台）换行；输入法组字期间的 Enter 只确认
 * 候选词（见 lib/keyboard/ime.ts）。
 *
 * 其余修饰键组合一律 `ignore`，而不是交还给编辑器：Tiptap 的 HardBreak 自带 `Shift-Enter` 与 `Mod-Enter`
 * 两个换行绑定，放行就等于多出两个换行入口。换行只留 ⌥Enter 一个，这些组合必须在这里吃掉。
 *
 * 其中单独的 Shift+Enter 另给 `newline-hint`：它是跨产品的换行约定，用户按它就是想换行，这一刻正好告诉他
 * 这里的键是 ⌥Enter。别的组合看不出意图，不打扰。
 */
export function composerEnterAction(
  event: ComposerEnterKeyEvent,
  isComposing: boolean,
): ComposerEnterAction | null {
  if (event.key !== "Enter" || event.defaultPrevented || isImeComposing(event, isComposing)) return null;
  if (matchesShortcut(event, "queueMessage")) return "queue";
  if (event.altKey && !event.shiftKey && !event.metaKey && !event.ctrlKey) return "newline";
  if (event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey) return "newline-hint";
  return event.shiftKey || event.metaKey || event.ctrlKey || event.altKey ? "ignore" : "send";
}
