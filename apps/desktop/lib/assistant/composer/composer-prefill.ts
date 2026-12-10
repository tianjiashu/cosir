import { recoverComposerDraft, sessionDraftKey } from "./composer-drafts";

/**
 * 主输入框的可访问名（`thread.aui.tsx` 的 `InlineComposerInput aria-label`）：只有会话页的主输入框叫这个名字，聚焦按它找。
 */
const SESSION_COMPOSER_LABEL = "消息输入";

/**
 * 把一段预填文字放进会话的主输入框并聚焦，不发送：用户改完自己发。
 *
 * 复用失败恢复的入口（`recoverComposerDraft`）：输入框在场就并到已有内容之前，不在场（还没打开那个会话）就并进它的草稿，
 * 打开会话时随草稿恢复；聚焦逐帧等到输入框可编辑为止。所以「让 Cosir 修复」（本会话）与配置页的「让 Cosir 帮我…」
 * （先打开新会话）走同一条路。
 */
export async function prefillSessionComposer(sessionId: number, text: string): Promise<void> {
  await recoverComposerDraft(sessionDraftKey(sessionId), { text, attachments: [] });
  focusSessionComposer();
}

/** 内容刚放回主输入框（预填、再次编辑）后聚焦它，光标在末尾；输入框还在恢复时逐帧等到可编辑为止。 */
export function focusSessionComposer(): void {
  focusVisibleComposer(performance.now() + FOCUS_WAIT_MS);
}

/** 刚打开的会话页要等挂载与草稿恢复（恢复期间输入框不可编辑），最多等这么久再放弃聚焦。 */
const FOCUS_WAIT_MS = 2_000;

/**
 * 聚焦可见、可编辑且已有内容的主输入框，并把光标放到末尾；还没有就逐帧再找，到时限放弃（预填的文字已在草稿里，不丢）。保活的
 * 会话页（切到配置页时）隐藏着，`offsetParent` 为空，不会被选中；编辑器（ProseMirror）跟随 DOM 选区同步光标。
 */
function focusVisibleComposer(deadline: number): void {
  const editor = [...document.querySelectorAll<HTMLElement>(`[contenteditable="true"][aria-label="${SESSION_COMPOSER_LABEL}"]`)]
    .find((element) => element.offsetParent !== null && element.textContent !== "");
  if (!editor) {
    if (performance.now() < deadline) requestAnimationFrame(() => focusVisibleComposer(deadline));
    return;
  }
  editor.focus();
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(editor);
  range.collapse(false);
  selection.removeAllRanges();
  selection.addRange(range);
}
