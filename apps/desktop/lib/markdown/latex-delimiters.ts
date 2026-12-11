/** 行首允许的前缀：缩进、引用符号与一个列表标记。 */
const LINE_PREFIX = String.raw`^[ \t>]*(?:(?:[-*+]|\d+[.)])[ \t]+)?`;

/**
 * 里面的反斜杠括号不是公式，整段跳过：代码块（没写完的算到文末）、行内代码（不跨段落）、已有的 `$$` 公式（行距
 * `\\[4pt]` 会被看成开头）、链接地址（`A_\(B\)`）。`\x60` 是反引号。
 */
const LITERAL = [
  LINE_PREFIX + String.raw`(?<fence>\x60{3,}|~{3,})[^]*?(?:\n[ \t>]*\k<fence>[\x60~]*[ \t]*$|(?![^]))`,
  String.raw`(?<!\x60)(?<tick>\x60+)(?!\x60)(?:(?!\n[ \t]*\n)[^])*?(?<!\x60)\k<tick>(?!\x60)`,
  String.raw`\$\$[^]*?(?:\$\$|(?![^]))`,
  String.raw`(?<!\\)\]\((?:\\.|[^\\()\n]|\((?:\\.|[^\\()\n])*\))*\)`,
].join("|");

/** 公式里不会再有一个同样的开头（`(?!(?<!\\)…)`）；不写明的话，一长串没闭合的开头每个都要扫到文末。 */
const INLINE = String.raw`(?<!\\)\\\((?<inline>(?:(?!(?<!\\)\\\()[^\n\x60])+?)\\\)`;

/**
 * 独立公式要么整个在一行里，要么 `\[` 与 `\]` 各占一行。跨行却和内容挤在一行的不换：渲染端把 `$$` 后面同一行的字当成围栏
 * 信息，找不到结尾就一直吞到文末。要求独占行也是为了不碰引文编号 `\[1\]`；不越过空行（LaTeX 的独立公式里本来就不能有），
 * 没写完的 `\[` 才不会把后面的正文连到下一个公式的结尾。
 */
const DISPLAY = String.raw`(?<=${LINE_PREFIX})\\\[(?<display>(?:(?!(?<!\\)\\\[)[^\n])+?|[ \t]*\n(?:(?!(?<!\\)\\\[|\n[ \t>]*\n)[^])+?\n[ \t>]*)\\\](?=[ \t]*$)`;

const DELIMITERS = new RegExp(`(?<literal>${LITERAL})|${INLINE}|${DISPLAY}`, "gm");

/**
 * 把模型常用的 LaTeX 定界符 `\(…\)`、`\[…\]` 换成渲染端认的 `$$`；没写完的先保持原样。
 *
 * 在解析之前换，不给解析器加语法：流式渲染先把正文切块、再修补没写完的标记、最后才解析，公式里以 `-` 开头的一行会先被切成
 * 列表。不用适配器自带的 `normalizeMathDelimiters`：它把行内公式换成 `$…$`，而单美元写法没有开（`$HOME 和 $PATH`
 * 会被当成公式），还会改坏引文编号与引用里的公式。
 *
 * 只换定界符、不动行：阅读器的行号、大纲与摘录位置都按原文的行算。
 */
export function dollarMath(text: string): string {
  if (!/\\[([]/.test(text)) return text;
  return text.replace(DELIMITERS, (match: string, ...rest: unknown[]) => {
    const [offset, whole, groups] = rest.slice(-3) as [number, string, Record<string, string | undefined>];
    if (groups.literal !== undefined) return match;
    // 紧挨着别的美元符号或公式时隔开一格，否则连成更长的一串，渲染端认不出边界。
    const before = /\$$|\\\)$/.test(whole.slice(Math.max(0, offset - 2), offset)) ? " " : "";
    const after = whole[offset + match.length] === "$" ? " " : "";
    return `${before}$$${groups.inline ?? groups.display}$$${after}`;
  });
}
