/**
 * 把页面上的代码块还原成代码原文：复制回复与对话摘录共用，各处不自己拼行。
 *
 * 渲染库把每行代码画成 `code` 下的一个 span，行与行之间没有换行字符；空行例外，它的 span 里放着一个 `\n` 占位，
 * 照抄再按行拼接会让空行翻倍。库换了写法时由 e2e rendered-code-text 发现。
 */
const BLANK_LINE_PLACEHOLDER = "\n";

export function renderedCodeLines(code: Element): Element[] {
  return [...code.querySelectorAll(":scope > span")];
}

/** 把若干代码行拼回原文；`textOf` 给出一行里要取的文字（默认整行，摘录只取选中的部分）。 */
export function joinCodeLines(lines: readonly Element[], textOf: (line: Element) => string = (line) => line.textContent ?? ""): string {
  return lines.map((line) => (line.textContent === BLANK_LINE_PLACEHOLDER ? "" : textOf(line))).join("\n");
}
