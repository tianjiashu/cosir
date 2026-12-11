import { describe, expect, it } from "vitest";

import { quoteHeadline } from "@/lib/assistant/capsules";

describe("quoteHeadline", () => {
  it.each([
    ["\n\n第一行\\\n第二行", "第一行"],
    ["## 标题 `code`", "标题 code"],
    ["- [x] 完成甲\n- [ ] 待办", "完成甲"],
    ["1. - 内乙\n2. 外乙", "内乙"],
    ["| | |\n| - | - |\n| | 一百万 |", "一百万"],
    ["```ts\n\nconst a = 1;\n```", "const a = 1;"],
    ["2 \\* 3 与 <https://a.com/x>", "2 * 3 与 https://a.com/x"],
    ["包含**加粗（重点）**内容", "包含加粗（重点）内容"],
    ['<div align="center">\n<b>居中</b>\n</div>', "居中"],
    ["![图](a.png)", ""],
  ])("%j → %j", (text, headline) => expect(quoteHeadline(text)).toBe(headline));
});
