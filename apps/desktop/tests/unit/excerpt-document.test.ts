import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";

import { QUOTE_TEXT_MAX } from "@/lib/assistant/capsules";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";
import { fileSelectionQuote, sourceExcerpt } from "@/lib/workspace-files/file-selection-quote";

const parse = (source: string) => fromMarkdown(source, {
  extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()],
});

describe("excerpt document", () => {
  it("does not reserve a truncation marker when every part fits exactly", () => {
    const first = "a".repeat(QUOTE_TEXT_MAX - 3);
    expect(excerptDocument([{ kind: "markdown", text: first }, { kind: "markdown", text: "b" }]))
      .toBe(`${first}\n\nb`);
  });
  it("keeps short lists and GFM tables exactly as selected", () => {
    const text = "1. first\n2. second\n\n| A | B |\n| --- | --- |\n| x | y |";
    expect(excerptDocument([{ kind: "markdown", text }])).toBe(text);
  });

  it("closes adaptive fences at all three code entry points", () => {
    for (const excerpt of [
      plainTextExcerpt("before\n```\nafter")!,
      sourceExcerpt("sample.ts", "before\n```\nafter"),
      excerptDocument([{ kind: "code", language: "js", text: "before\n```\nafter" }])!,
    ]) {
      const tree = parse(`${excerpt}\n\nafter quote`);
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
    const tree = parse(excerpt);
    expect(tree.children.map((node) => node.type)).toEqual(["code", "code", "paragraph"]);
    expect(tree.children[2]).toMatchObject({ children: [{ value: "sentinel" }] });
  });

  it("budgets delimiters, separators and the marker even with enormous fences", () => {
    const backticks = "`".repeat(7995);
    for (const excerpt of [plainTextExcerpt(backticks)!, sourceExcerpt("sample.ts", backticks)]) {
      expect(excerpt.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
      const tree = parse(`${excerpt}\n\nsentinel`);
      expect(tree.children[0]).toMatchObject({ type: "code" });
      expect(tree.children[1]).toMatchObject({ type: "paragraph" });
      expect(excerpt).toContain("已截断");
    }
  });

  it("trims long Markdown by syntax and does not let the next message enter a fence", () => {
    const excerpt = excerptDocument([
      { kind: "markdown", text: "1. first\n2. " + "x".repeat(10000) },
      { kind: "code", text: "later", language: "text" },
    ])!;
    expect(excerpt.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
    expect(excerpt).toContain("已截断");
    expect(parse(`${excerpt}\n\nsentinel`).children.at(-1)).toMatchObject({ type: "paragraph" });
  });

  it("attaches file location without changing already serialized content", () => {
    const text = sourceExcerpt("sample.py", "```\nhello");
    expect(fileSelectionQuote("sample.py", text, { lines: "4-5" })).toMatchObject({ text, lines: "4-5" });
  });
});
