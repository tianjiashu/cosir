import { describe, expect, it } from "vitest";

import {
  parseCapsules,
  serializeCapsule,
  type QuoteCapsule,
} from "@/lib/assistant/capsules";
import { QUOTE_TEXT_MAX } from "@/electron/shared/quote-limits";
import { webQuote } from "@/lib/browser/web-quote";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";
import { resolveLink, type LinkBase } from "@/lib/links/resolve-link";
import { FileEntryActions } from "@/lib/files/file-entry-actions";
import { WorkspaceFileScope } from "@/lib/files/file-scope";

/**
 * 对抗测试 A · 不变量 3「摘录来源语法前后端一致」与不变量 2 的「摘录不截断」「工作区引用保留 lines / page」。

 */

// 不变量 3：五种 source、url 只配 web、带 path 不带 source、非法组合整段为普通文本、空白与数字的判定前后端一致——
// 这些跨语言用例已并入契约 `lib/assistant/capsules/contract/capsule-grammar-cases.json`（前端 `capsules.test.ts`、
// 后端 `test_capsule_marks.py` 读同一份）。这里只留前端一侧独有的写入往返。
describe("摘录来源语法（前端一侧）", () => {
  // 守：写入口只经 serializeCapsule；类型允许的任意摘录写出来再读回，必须仍是胶囊，不能悄悄变成一段带实体的普通文本。
  it("五种来源的摘录写出后都能读回原样", () => {
    for (const source of ["reply", "user", "tool", "terminal", "web"] as const) {
      const quote: QuoteCapsule = { kind: "quote", source, text: "a\n`b`~", note: "看\"这\"" };
      expect(parseCapsules(serializeCapsule(quote))).toEqual([{ type: "capsule", capsule: quote }]);
    }
  });
});

// 不变量 2：摘录原样收下，不截断——太长的由入口整段不收（`quote-limits`）。悄悄截掉后用户会以为整段都给了模型。
describe("摘录原文不截断", () => {
  it("网页选中文字：再长、含 <tag> 与 emoji 都原样", () => {
    const text = `用法：在模板里写 <div class="x"> 包住内容。\n\n${"说明文字😀。".repeat(3000)}`;
    expect(webQuote(text, "https://docs.example.com/a")).toEqual({ kind: "quote", source: "web", url: "https://docs.example.com/a", text });
  });

  it("网页右键推来的空白选区不产出摘录（不加一条空摘录）", () => {
    expect(webQuote(" \n\t ", "https://e.com")).toBeNull();
  });

  it("代码与 Markdown：内容完整、没有截断记号", () => {
    const long = "😀a".repeat(QUOTE_TEXT_MAX);
    expect(excerptDocument([{ kind: "markdown", text: long }])).toBe(long);
    expect(plainTextExcerpt(long)).toBe(`\`\`\`text\n${long}\n\`\`\``);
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
