import type { Nodes, Root } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown, gfmToMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown, mathToMarkdown } from "mdast-util-math";
import { toMarkdown } from "mdast-util-to-markdown";
import { cjkFriendlyToMarkdown } from "mdast-util-to-markdown-cjk-friendly";
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";

import { dollarMath } from "./latex-delimiters";

/**
 * 在渲染之外读写 Markdown 时用的语法，与渲染端（`markdown-rendering-config.ts`）认的一致：GFM、`$$` 公式（`\(…\)`、`\[…\]` 先换成它）、中文旁边的粗体。
 * 漏掉一种，渲染得出来的内容写回去就会被当成普通字符转义，再渲染时变样。
 */
const MATH = { singleDollarTextMath: false };

export function parseMarkdown(text: string): Root {
  return fromMarkdown(dollarMath(text), {
    extensions: [gfm(), math(MATH), cjkFriendlyExtension()],
    mdastExtensions: [gfmFromMarkdown(), mathFromMarkdown()],
  });
}

export function serializeMarkdown(tree: Nodes): string {
  return toMarkdown(tree, {
    bullet: "-",
    rule: "-",
    extensions: [gfmToMarkdown({ tablePipeAlign: false }), mathToMarkdown(MATH), cjkFriendlyToMarkdown()],
    handlers: {
      // 词中间的下划线不是强调语法，转义只会让标识符（`user_name`）多出反斜杠。
      text: (node: { value: string }, _, state, info) => state.safe(node.value, info).replace(/(?<=[\p{L}\p{N}])\\_(?=[\p{L}\p{N}])/gu, "_"),
    },
  }).trim();
}

const PHRASING_PARENTS = new Set(["paragraph", "heading", "tableCell", "strong", "emphasis", "delete", "link", "linkReference"]);

/** Markdown 里看得见的文字，不带任何标记；块与块、行与行之间换行，同一行的单元格之间空一格。 */
export function markdownText(node: Nodes): string {
  if (node.type === "html") return node.value.replace(/<[^>]*>/g, "");
  if ("value" in node) return node.value;
  if (node.type === "break") return "\n";
  if (!("children" in node)) return "";
  return node.children.map(markdownText).join(node.type === "tableRow" ? " " : PHRASING_PARENTS.has(node.type) ? "" : "\n");
}
