import { describe, expect, it } from "vitest";

import {
  parseCapsules,
  QUOTE_TEXT_MAX,
  serializeCapsule,
  type QuoteCapsule,
} from "@/lib/assistant/capsules";
import { pageActionItem, pageAddressQuote, webQuote } from "@/lib/browser/page-to-conversation";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";
import { resolveLink, type LinkBase } from "@/lib/links/resolve-link";
import { FileEntryActions } from "@/lib/files/file-entry-actions";
import { WorkspaceFileScope } from "@/lib/files/file-scope";

/**
 * 对抗测试 A · 不变量 3「摘录来源语法前后端一致」与不变量 2 的「摘录 8000 字上限」「工作区引用保留 lines / page」。

 */

/** 文本里有没有落单的 UTF-16 代理项（切断了一个 emoji）：这样的字符串发给后端会成为无法编码成 UTF-8 的 str。 */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// 不变量 3：五种 source、url 只配 web、带 path 不带 source、非法组合整段为普通文本、空白与数字的判定前后端一致——
// 这些跨语言用例已并入契约 `lib/assistant/capsules/contract/capsule-grammar-cases.json`（前端 `capsules.test.ts`、
// 后端 `test_capsule_marks.py` 读同一份）。这里只留前端一侧独有的写入往返。
describe("摘录来源语法（前端一侧）", () => {
  // 守：写入口只经 serializeCapsule；类型允许的任意摘录写出来再读回，必须仍是胶囊，不能悄悄变成一段带实体的普通文本。
  it("五种来源的摘录写出后都能读回原样", () => {
    for (const source of ["reply", "user", "agent-message", "terminal", "web"] as const) {
      const quote: QuoteCapsule = { kind: "quote", source, text: "a\n`b`~", note: "看\"这\"" };
      expect(parseCapsules(serializeCapsule(quote))).toEqual([{ type: "capsule", capsule: quote }]);
    }
  });
});

// 不变量 2：摘录 8000 字上限——所有产出摘录的入口都要守，超限的消息会在后端发送时被整条拒绝（CAPSULE_QUOTE_TOO_LONG）。
describe("摘录产出方守 8000 字上限", () => {
  it("网页选中文字：超长时裁到上限以内", () => {
    const quote = webQuote("段落。".repeat(5000), "https://e.com/a");
    expect(quote).not.toBeNull();
    expect(quote!.text.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
    expect(quote!.source).toBe("web");
  });

  it("网页右键推来的空白选区不产出摘录（不加一条空摘录）", () => {
    expect(pageActionItem({ kind: "quote", tabId: "t", sessionId: 1, url: "https://e.com", title: "", text: " \n\t " })).toBeNull();
  });

  // 缺陷：面板工具栏「把网址添加到对话」把页面标题原样作摘录正文，没有经过 excerptDocument 的上限；标题可以任意长
  // （document.title 不限长），加进输入框后整条消息在发送时被后端以 CAPSULE_QUOTE_TOO_LONG 拒绝。
  it("网址摘录：超长页面标题也裁到上限以内", () => {
    const quote = pageAddressQuote("https://e.com/a", "标题".repeat(6000));
    expect(quote.text.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
  });

  // 缺陷：网页选中的是纯文本，却按 Markdown 交给 excerptDocument；超长且含一个看起来像 HTML 的标签（技术文档里很常见）时，
  // fitMarkdown 按「含 HTML 整段舍弃」处理，结果只剩「…（已截断）」——用户选了上万字，加进去的是一个截断记号。
  it("网页选中文字：超长且含 <tag> 时仍保留前面的原文，不只剩截断记号", () => {
    const text = `用法：在模板里写 <div class="x"> 包住内容。\n\n${"说明文字。".repeat(3000)}`;
    const quote = webQuote(text, "https://docs.example.com/a");
    expect(quote).not.toBeNull();
    expect(quote!.text).toContain("用法");
  });

  it("纯文本摘录（终端）超长时围栏闭合且在上限内", () => {
    const text = plainTextExcerpt("x".repeat(QUOTE_TEXT_MAX * 2));
    expect(text!.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
    expect(text!.trimEnd().endsWith("```")).toBe(true);
  });

  // 缺陷：截断按 UTF-16 下标二分（excerpt-document.ts 的 `part.text.slice(0, middle)` 与 fitMarkdown 的
  // `node.value.slice(0, middle)`），会把 emoji 的代理对切成两半；落单的代理项经 JSON 送到后端成为无法编码为 UTF-8 的
  // str（Python sqlite3 直接写入即 UnicodeEncodeError），摘录条里也显示成乱码方块。终端、文件、对话、网页摘录都经这里。
  it("超长代码摘录截断不切断 emoji 的代理对", () => {
    for (const padding of ["", "a"]) {
      const text = excerptDocument([{ kind: "code", text: padding + "😀".repeat(QUOTE_TEXT_MAX), language: "text" }]);
      expect(text).not.toBeNull();
      expect(text!.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
      expect(LONE_SURROGATE.test(text!)).toBe(false);
    }
  });

  it("超长 Markdown 摘录截断不切断 emoji 的代理对", () => {
    for (const padding of ["", "a"]) {
      const text = excerptDocument([{ kind: "markdown", text: padding + "😀".repeat(QUOTE_TEXT_MAX) }]);
      expect(text).not.toBeNull();
      expect(text!.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
      expect(LONE_SURROGATE.test(text!)).toBe(false);
    }
  });
});

// 不变量 2：工作区引用保留 lines——链接带的行号走到「添加到对话」产出的 <ref> 上，且产出的标签前后端都还认得。
describe("添加到对话保留行号", () => {
  const base: LinkBase = { workspaceRoot: "/repo", documentDir: "" };
  const scope = WorkspaceFileScope.of(3, "/repo");
  const refOf = (href: string) => {
    const target = resolveLink(href, base);
    expect(target).not.toBeNull();
    const located = FileEntryActions.locate(target!, scope, false);
    expect(located).not.toBeNull();
    return scope.entryCapsule(located!.entry.path, false, located!.entry.locator);
  };

  it("#L12-L14、:42、倒序 #L20-L10 都落在 ref 的 lines 上", () => {
    expect(refOf("src/a.py#L12-L14")).toEqual({ kind: "ref", path: "src/a.py", lines: "12-14" });
    expect(refOf("src/a.py:42")).toEqual({ kind: "ref", path: "src/a.py", lines: "42" });
    expect(refOf("src/a.py#L20-L10")).toEqual({ kind: "ref", path: "src/a.py", lines: "20" });
  });

  // 缺陷（低）：行号按 Number 换算再 String 写回，超过 2^53 的行号写成 `1e+22`，标签不再合法，
  // 整个引用在输入框与后端都退化成普通文本（用户以为加了引用，模型只看到一串字）。
  it("超长行号产出的 ref 仍能被解析回胶囊", () => {
    const capsule = refOf(`src/a.py#L${"9".repeat(22)}`);
    expect(parseCapsules(serializeCapsule(capsule))[0]?.type).toBe("capsule");
  });

  it("PDF 页码：entryCapsule 带 page 时写成 page 属性", () => {
    expect(scope.entryCapsule("docs/a.pdf", false, { page: 3 })).toEqual({ kind: "ref", path: "docs/a.pdf", page: "3" });
  });
});
