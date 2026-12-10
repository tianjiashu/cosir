import { codePointPrefix } from "@/electron/shared/code-point-prefix";
import { QUOTE_TEXT_MAX } from "@/lib/assistant/capsules";
import type { Nodes, Root, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTableToMarkdown } from "mdast-util-gfm-table";
import { toMarkdown } from "mdast-util-to-markdown";
import { gfmTable } from "micromark-extension-gfm-table";

/**
 * 摘录的一段：`markdown` 是 Markdown 源文（按语法树截断）；`code` 包成代码块；`text` 是不带结构的纯文本（网页选中的
 * 文字、页面标题、渲染后段落里选中的字），原样保留，超长时直接截前缀——它没有语法可言，按 Markdown 解析反而会把
 * 形似 HTML 的字当成标签、整段舍弃。
 */
export type ExcerptPart =
  | { kind: "markdown"; text: string }
  | { kind: "code"; text: string; language?: string }
  | { kind: "text"; text: string };

const TRUNCATED_MARK = "…（已截断）";
const SEPARATOR = "\n\n";
const markdownOptions = { extensions: [gfmTableToMarkdown()] };

function markdown(text: string): Root {
  return fromMarkdown(text, { extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()] });
}

function serialize(tree: Root): string {
  return toMarkdown(tree, markdownOptions).trimEnd();
}

function code(text: string, language: string | undefined): string {
  return serialize({ type: "root", children: [{ type: "code", lang: language || null, value: text }] });
}

function containsNode(node: Nodes, type: "code" | "html"): boolean {
  return node.type === type || ("children" in node && node.children.some((child) => containsNode(child, type)));
}

/**
 * Markdown 过长时在语法树里保留前缀。每次试序列化后才决定是否收下节点，
 * 因为围栏长度、列表缩进及表格转义都不能从原文长度推算。
 */
function fitMarkdown(source: string, budget: number): string {
  const root = markdown(source);
  // HTML 标签可跨多个 mdast 节点配对；超预算时整段舍弃，不切断标签，也不把合法 HTML 改成文字。
  if (containsNode(root, "html")) return "";
  const kept: Root = { type: "root", children: [] };
  const fits = () => serialize(kept).length <= budget;

  const append = (node: RootContent, siblings: RootContent[]): boolean => {
    siblings.push(node);
    if (fits()) return true;
    siblings.pop();
    if ("children" in node) {
      const partial = { ...node, children: [] } as RootContent;
      siblings.push(partial);
      for (const child of node.children as RootContent[]) {
        if (!append(child, (partial as typeof node).children as RootContent[])) break;
      }
      if (fits() && "children" in partial && partial.children.length) return false;
      siblings.pop();
    }
    if ("value" in node && typeof node.value === "string") {
      let low = 0;
      let high = node.value.length;
      let best = "";
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const prefix = codePointPrefix(node.value, middle);
        const candidate = { ...node, value: prefix } as RootContent;
        siblings.push(candidate);
        if (fits()) {
          best = prefix;
          low = middle + 1;
        } else {
          high = middle - 1;
        }
        siblings.pop();
      }
      if (best) siblings.push({ ...node, value: best } as RootContent);
    }
    return false;
  };

  for (const child of root.children) if (!append(child, kept.children)) break;
  return serialize(kept);
}

/**
 * 摘录的唯一输出边界（所有摘录胶囊的原文都经这里，上限与后端 `QuoteCapsule.MAX_TEXT_LENGTH` 同值）：短 Markdown 与
 * 纯文本保留原样，代码经序列化闭合流式围栏；超长时 Markdown 按 AST 裁剪，纯文本截前缀。
 * 代码在内容内部裁剪，含 HTML 的超长 Markdown 片段整体舍弃，避免切断跨节点标签。HTML 渲染能力保持不变。
 * 上限计算包含块间空行、动态围栏和截断标记；一切截断都在码点边界（`codePointPrefix`），不留落单的代理项。
 */
export function excerptDocument(parts: readonly ExcerptPart[], max = QUOTE_TEXT_MAX): string | null {
  const nonempty = parts.filter((part) => part.text.trim());
  if (!nonempty.length) return null;
  const serialized = nonempty.map((part) => {
    if (part.kind === "code") return code(part.text, part.language);
    if (part.kind === "text") return part.text.trim();
    const tree = markdown(part.text);
    return containsNode(tree, "code") ? serialize(tree) : part.text.trim();
  });
  const complete = serialized.join(SEPARATOR);
  if (complete.length <= max) return complete;
  const output: string[] = [];
  for (let index = 0; index < nonempty.length; index++) {
    const part = nonempty[index];
    const remaining = max - output.join(SEPARATOR).length - (output.length ? SEPARATOR.length : 0);
    const whole = serialized[index];
    if (whole.length <= remaining && (index === nonempty.length - 1 || whole.length + SEPARATOR.length + TRUNCATED_MARK.length <= remaining)) {
      output.push(whole);
      continue;
    }

    if (part.kind === "code") {
      let low = 0;
      let high = part.text.length;
      let best = "";
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        const candidate = code(codePointPrefix(part.text, middle) + "\n" + TRUNCATED_MARK, part.language);
        if (candidate.length <= remaining) {
          best = candidate;
          low = middle + 1;
        } else high = middle - 1;
      }
      if (best) output.push(best);
    } else {
      const budget = Math.max(0, remaining - SEPARATOR.length - TRUNCATED_MARK.length);
      const prefix = part.kind === "text" ? codePointPrefix(whole, budget).trimEnd() : fitMarkdown(part.text, budget);
      const suffix = prefix ? SEPARATOR : "";
      if (prefix.length + suffix.length + TRUNCATED_MARK.length <= remaining)
        output.push(prefix + suffix + TRUNCATED_MARK);
    }
    break;
  }
  return output.join(SEPARATOR) || null;
}
