import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";

import { excerptDocument } from "@/lib/text-selection/excerpt-document";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";
import { fileSelectionQuote, sourceExcerpt } from "@/lib/workspace-files/file-selection-quote";

describe("excerpt document", () => {
  it("keeps every part whole however long, separated by a blank line", () => {
    const first = "a".repeat(20_000);
    expect(excerptDocument([{ kind: "markdown", text: first }, { kind: "markdown", text: "b" }])).toBe(`${first}\n\nb`);
  });
  it("keeps short lists and GFM tables exactly as selected", () => {
    const text = "1. first\n2. second\n\n| A | B |\n| --- | --- |\n| x | y |";
    expect(excerptDocument([{ kind: "markdown", text }])).toBe(text);
  });

  // 潜在缺陷：为了闭合围栏把整段重写一遍，粗体紧贴中文标点、公式与标识符被转义坏。
  it("里面有代码块的源文一字不动，只给没闭合的围栏补结尾", () => {
    const list = "- 包含**加粗（重点）**内容，公式 $$a_b*c$$，~~删除~~\n\n  ```js\n  run()\n  ```";
    expect(excerptDocument([{ kind: "markdown", text: list }])).toBe(list);
    for (const open of ["````md\n```js\nrun()", "~~~py\nprint(1)"]) {
      expect(excerptDocument([{ kind: "markdown", text: `${list}\n\n${open}` }])).toBe(`${list}\n\n${open}\n${/^[`~]+/.exec(open)![0]}`);
    }
    // 列表里没闭合的围栏到外面的空行就结束，不用补。
    expect(excerptDocument([{ kind: "markdown", text: "- 步骤\n\n  ```js\n  run()" }])).toBe("- 步骤\n\n  ```js\n  run()");
  });

  it("closes adaptive fences at all three code entry points", () => {
    for (const excerpt of [
      plainTextExcerpt("before\n```\nafter")!,
      sourceExcerpt("sample.ts", "before\n```\nafter"),
      excerptDocument([{ kind: "code", language: "js", text: "before\n```\nafter" }])!,
    ]) {
      const tree = fromMarkdown(`${excerpt}\n\nafter quote`);
      expect(tree.children[0]).toMatchObject({ type: "code", value: "before\n```\nafter" });
      expect(tree.children[1]).toMatchObject({ type: "paragraph" });
    }
  });

  it("keeps separate parents as separate fenced blocks and leaves following prose outside", () => {
    const excerpt = excerptDocument([
      { kind: "code", language: "text", text: "first\n```" },
      { kind: "code", language: "text", text: "second" },
      { kind: "markdown", text: "sentinel" },
    ])!;
    const tree = fromMarkdown(excerpt);
    expect(tree.children.map((node) => node.type)).toEqual(["code", "code", "paragraph"]);
    expect(tree.children[2]).toMatchObject({ children: [{ value: "sentinel" }] });
  });

  it("attaches file location without changing already serialized content", () => {
    const text = sourceExcerpt("sample.py", "```\nhello");
    expect(fileSelectionQuote("sample.py", text, { lines: "4-5" })).toMatchObject({ text, lines: "4-5" });
  });
});
