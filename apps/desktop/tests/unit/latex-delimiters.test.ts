import { describe, expect, it } from "vitest";

import { dollarMath } from "@/lib/markdown/latex-delimiters";

describe("dollarMath", () => {
  it.each([
    ["行内", "设 \\(a_1+b_1\\) 与 \\( c \\) 成立", "设 $$a_1+b_1$$ 与 $$ c $$ 成立"],
    ["独立多行", "前\n\n\\[\na = b\n- c\n\\]\n\n后", "前\n\n$$\na = b\n- c\n$$\n\n后"],
    ["独立单行", "\\[a=b\\]", "$$a=b$$"],
    ["引用与列表里", "> \\[\n> a\n> \\]\n\n1. 第一步\n   \\[\n   b\n   \\]\n- \\[c\\]", "> $$\n> a\n> $$\n\n1. 第一步\n   $$\n   b\n   $$\n- $$c$$"],
    ["公式里的换行间距", "\\[\na \\\\[4pt] b\n\\]", "$$\na \\\\[4pt] b\n$$"],
    ["独立公式的文字里套行内公式", "\\[\na \\text{若 \\(x>0\\)}\n\\]", "$$\na \\text{若 \\(x>0\\)}\n$$"],
    // 紧挨着的美元符号会连成更长的一串，渲染端认不出边界。
    ["相邻的公式与金额", "\\(a\\)\\(b\\)$5", "$$a$$ $$b$$ $5"],
    ["代码之后的公式照常换", "`x` 与 \\(y\\)", "`x` 与 $$y$$"],
    ["落单的反引号不挡住后面的段落", "少写了 ` 一个\n\n\\(y\\) 与 ` 再一个", "少写了 ` 一个\n\n$$y$$ 与 ` 再一个"],
  ])("换成 $$：%s", (_name, text, expected) => expect(dollarMath(text)).toBe(expected));

  // 潜在缺陷：把不是公式的反斜杠括号当成公式，正文变样或链接打不开。
  it.each([
    ["行内代码", "用 `\\(x\\)` 写，``\\(`\\)`` 也是"],
    ["代码块", "```tex\n\\(x\\)\n\n\\[\ny\n\\]\n```"],
    ["列表项开头的代码块", "- ```tex\n  \\(x\\)\n\n  \\(y\\)\n  ```"],
    ["波浪线代码块", "~~~\n\\(x\\)\n~~~"],
    ["还没写完的代码块", "```tex\n\\(x\\)"],
    ["已有的公式里的换行间距", "$$\na \\\\[4pt] b \\\\[4pt]\n$$"],
    ["引文编号", "见 \\[1\\] 与 \\[2\\]。\n\n\\[1\\] 作者"],
    ["待办字面", "- \\[ \\] 待办"],
    ["网址里的括号", "[维基](https://example.com/A_\\(B\\)) 与 [图](a\\(1\\).png \"说明\")"],
    ["反斜杠本身的转义", "匹配 \\\\(foo\\\\)"],
    ["还没写完", "设 \\(a_1+\n\n\\[\nb"],
    // 起止与内容同行又跨行：换成 `$$` 后这一行会被当成围栏信息，直到文末都算公式。
    ["跨行却不独占行", "\\[a\n+b\\]\n\n后文"],
    ["没写完的开头不连到后面的结尾", "\\[\na\n\n正文\n\\]"],
    ["金额与变量", "$5 到 $10，$HOME 与 $PATH"],
  ])("保持原样：%s", (_name, text) => expect(dollarMath(text)).toBe(text));

  // 每来一个字就整篇算一次：很长的正文与故意刁难的输入都不能卡住界面。
  it("长正文与极端输入都很快", () => {
    const long = Array.from({ length: 2_000 }, (_, index) => `第${index}段 \\(x_${index}\\) 与 \`code\`。\n\n\\[\ny\n\\]\n`).join("\n");
    for (const text of [long, "\\(".repeat(20_000), "\\[\n".repeat(20_000), `\\(${"`a ``".repeat(8_000)}`, `\\(${"](((".repeat(8_000)}`, `\\(${" ".repeat(40_000)}`, `\\(${"> - ".repeat(8_000)}`]) {
      const start = performance.now();
      dollarMath(text);
      expect(performance.now() - start, text.slice(0, 20)).toBeLessThan(200);
    }
  });

  it("行数不变：阅读器的行号、大纲与摘录位置都按原文的行算", () => {
    const text = "# 标题\n\n\\(a\\)\\(b\\)\n\n\\[\nc\n\\]\n\n- \\[d\\]\n\n## 结尾";
    expect(dollarMath(text).split("\n")).toHaveLength(text.split("\n").length);
  });
});
