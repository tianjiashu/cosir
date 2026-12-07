import { describe, expect, it } from "vitest";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";

import { QUOTE_TEXT_MAX } from "@/lib/assistant/capsules";
import { excerptDocument } from "@/lib/text-selection/excerpt-document";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";
import { sourceExcerpt } from "@/lib/workspace-files/file-selection-quote";

const parse = (text: string) => fromMarkdown(text, {
  extensions: [gfmTable()], mdastExtensions: [gfmTableFromMarkdown()],
});

describe("adversarial excerpt boundaries", () => {
  it("keeps code input literal through source and plain-text entry points", () => {
    const original = "<script>alert(1)</script>\n```\n~~~\n[link](https://example.test)\n\n    indented";
    for (const excerpt of [sourceExcerpt("source.ts", original), plainTextExcerpt(original)!]) {
      const nodes = parse(`${excerpt}\n\nSENTINEL`).children;
      expect(nodes[0]).toMatchObject({ type: "code", value: original });
      expect(nodes[1]).toMatchObject({ type: "paragraph", children: [{ value: "SENTINEL" }] });
    }
  });

  it("closes a short unfinished Markdown fence before a later part", () => {
    const excerpt = excerptDocument([
      { kind: "markdown", text: "```js\nconst x = 1" },
      { kind: "markdown", text: "FOLLOWING_PART" },
    ])!;
    expect(parse(`${excerpt}\n\nSENTINEL`).children.map((node) => node.type))
      .toEqual(["code", "paragraph", "paragraph"]);
  });

  it("leaves later Markdown outside a finished excerpt with an unfinished fence", () => {
    const excerpt = excerptDocument([{ kind: "markdown", text: "~~~py\nprint(1)" }])!;
    const nodes = parse(`${excerpt}\n\nSENTINEL`).children;
    expect(nodes.map((node) => node.type)).toEqual(["code", "paragraph"]);
  });

  it("preserves supported short inline and block HTML as markup", () => {
    for (const text of ["Before <span>inside</span> after", "<div><strong>bold</strong></div>"]) {
      expect(excerptDocument([{ kind: "markdown", text }])).toBe(text);
    }
  });

  it("keeps the marker and later sentinel outside truncated nested structures", () => {
    const sources = [
      "1. first\n   - nested\n     - " + "x".repeat(12000),
      "| A | B |\n| --- | --- |\n| x | " + "x".repeat(12000) + " |",
      "# heading\n\n> [label](https://example.test/" + "a".repeat(12000) + ")",
      "```js\n" + "x".repeat(12000),
    ];
    for (const source of sources) {
      const excerpt = excerptDocument([{ kind: "markdown", text: source }])!;
      expect(excerpt.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
      expect(excerpt).toContain("已截断");
      const nodes = parse(`${excerpt}\n\nSENTINEL`).children;
      expect(nodes.at(-1)).toMatchObject({ type: "paragraph", children: [{ value: "SENTINEL" }] });
    }
  });

  it.each([
    ["block", "<div><strong>" + "x".repeat(12000) + "</strong></div>"],
    ["inline", "before <span>" + "x".repeat(12000) + "</span> after"],
  ])("does not split paired %s HTML tags when the fragment exceeds the budget", (_name, source) => {
    const excerpt = excerptDocument([
      { kind: "markdown", text: "kept prefix" },
      { kind: "markdown", text: source },
    ])!;
    expect(excerpt.length).toBeLessThanOrEqual(QUOTE_TEXT_MAX);
    expect(excerpt).toContain("kept prefix");
    expect(excerpt).toContain("已截断");
    expect(excerpt).not.toContain("<");
    expect(parse(`${excerpt}\n\nSENTINEL`).children.at(-1))
      .toMatchObject({ type: "paragraph", children: [{ value: "SENTINEL" }] });
  });
});
