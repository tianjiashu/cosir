import { includesFormula, renderedProseClipboard } from "@/lib/markdown/rendered-prose";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";

/**
 * 复制页面上选中的内容：浮条与右键菜单的「复制」都走浏览器自己的复制，与 ⌘C 完全一样（高亮了什么就是什么，格式一并带上）。
 * 没有选区时 `execCommand` 照样报告成功，所以先看选区还在不在。
 */
export function copySelection(): void {
  if (window.getSelection()?.isCollapsed ?? true) return reportLostSelection("copy");
  if (document.execCommand("copy")) return void notify.success("已复制");
  notify.error("复制失败");
  void frontendLog("WARNING", "selection_copy_failed", "浏览器没有执行选区的复制");
}

/** 动作执行时选区没了（回复还在生成、内容被替换）：说明原因，不让点击无声落空。 */
export function reportLostSelection(action: "copy" | "quote"): void {
  notify.error("选中的文字已经变了，请重新选择");
  void frontendLog("WARNING", "selection_lost_before_action", "动作执行时选区已不在", { data: { action } });
}

/**
 * 选区里有公式时接管浏览器的复制：一个公式在页面上有三份文字，浏览器会一起带走。其余内容浏览器复制得对，不接管。挂在
 * document 上，⌘C、应用菜单、浮条与右键菜单以及每一处渲染 Markdown 的界面都经过这里，应用启动时装一次。
 */
export function installFormulaCopy(): void {
  document.addEventListener("copy", (event) => {
    const selection = window.getSelection();
    if (event.defaultPrevented || !event.clipboardData || !selection || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    if (!includesFormula(range)) return;
    const common = range.commonAncestorContainer;
    const element = common instanceof Element ? common : common.parentElement!;
    const { text, html } = renderedProseClipboard([element.closest(".aui-md") ?? element], range);
    event.clipboardData.setData("text/plain", text);
    if (html !== undefined) event.clipboardData.setData("text/html", html);
    event.preventDefault();
  });
}
