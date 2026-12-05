import { beforeAll, describe, expect, it } from "vitest";

import { cjk } from "@streamdown/cjk";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";

import { codeHighlightPlugin } from "@/components/markdown/code-highlight-plugin";
import { markdownPlugins } from "@/components/markdown/markdown-rendering-config";
import { initHighlighting, languageHighlighter, plainTokens } from "@/lib/syntax/highlighter";

// 着色引擎是 WASM，应用在 `src/main.tsx` 渲染前初始化，单测在这里做同一件事。
beforeAll(initHighlighting);

describe("markdown rendering plugins", () => {
  it("keeps the four supported Streamdown plugins in one stable configuration", () => {
    expect(markdownPlugins).toEqual({ code: codeHighlightPlugin, math, mermaid, cjk });
  });

  // 目的：代码块与文件阅读器、diff 同一个着色服务；潜在缺陷：代码块另有一份 Shiki 实例与主题，颜色对不上。
  it("highlights code blocks with the shared GitHub themes, light and dark in one pass", async () => {
    await languageHighlighter("typescript");
    const result = codeHighlightPlugin.highlight({ code: "const a = 1;", language: "ts", themes: THEMES });
    const first = (result as { tokens: { content: string; htmlStyle?: Record<string, string> }[][] }).tokens[0][0];
    expect(first.content).toBe("const");
    expect(first.htmlStyle?.color).toBe("#CF222E");
    expect(first.htmlStyle?.["--shiki-dark"]).toBe("#FF7B72");
    expect(codeHighlightPlugin.supportsLanguage("shell" as never)).toBe(true);
    expect(codeHighlightPlugin.supportsLanguage("no-such-language" as never)).toBe(false);
  });

  // 目的：语言已就绪时代码块当场着色；潜在缺陷：重新挂载（滚回更早的消息）时还要等一轮异步，先闪原文。
  it("returns synchronously once the language is loaded", async () => {
    await new Promise((resolve) => codeHighlightPlugin.highlight({ code: "x", language: "python", themes: THEMES }, resolve));
    const sync = codeHighlightPlugin.highlight({ code: "def f(): pass", language: "py", themes: THEMES });
    expect(sync?.tokens[0][0].content).toBe("def");
  });

  // 目的：Streamdown 代码块只在拿到结果时更新，插件每次都要当场给结果；潜在缺陷：返回 null 又不回调，代码块停在
  // 首次挂载时的片段（流式回复里不写语言或写 text 的代码块只剩第一个字）。
  it.each(["", "text", "txt", "plaintext", "no-such-language"])("answers unknown fence %j with the code as plain text", (language) => {
    const code = "- `old_string` must match\n- `replace_all`";
    const result = codeHighlightPlugin.highlight({ code, language, themes: THEMES }, () => undefined);
    expect(result).toEqual(plainTokens(code));
  });

  // 目的：语言第一次用到、语法还在加载时，先给原文，加载完再经回调换成着色；潜在缺陷：加载期间代码块停在旧片段。
  it("answers plain text while the grammar loads, then delivers the highlighted result", async () => {
    const code = "fn main() {}";
    let delivered: unknown = null;
    const loadedOnce = new Promise<void>((resolve) => {
      const sync = codeHighlightPlugin.highlight({ code, language: "rust", themes: THEMES }, (result) => {
        delivered = result;
        resolve();
      });
      expect(sync).toEqual(plainTokens(code));
    });
    await loadedOnce;
    expect((delivered as { tokens: { content: string }[][] }).tokens[0][0].content).toBe("fn");
  });
});

const THEMES: ["github-light-default", "github-dark-default"] = ["github-light-default", "github-dark-default"];
