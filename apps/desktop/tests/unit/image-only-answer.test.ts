import { describe, expect, it } from "vitest";

import { isImageOnlyAnswer } from "@/components/conversation/turn/turn-answer-clipboard";

// 目的：回复里没有文字可复制时「复制回复」不出现；潜在缺陷：点了没反应，或有文字的回复也没了复制。
describe("isImageOnlyAnswer", () => {
  it.each([
    ["单独一张图", "![图](docs/a.png)"],
    ["几张图", "![图](docs/a.png)\n\n![图](http://127.0.0.1:5173/b.png)"],
    ["链接里的图", "[![图](docs/a.png)](http://127.0.0.1:9/r)"],
    ["引用式写法的本机图片", "![图][1]\n\n[1]: docs/a.png"],
    ["HTML 图片", '<img src="docs/a.png" alt="图">'],
  ])("%s：没有文字", (_name, markdown) => expect(isImageOnlyAnswer(markdown)).toBe(true));

  it.each([
    ["还没生成", ""],
    ["没有图片", "一段话"],
    ["图文都有", "看图：![图](docs/a.png)"],
    ["图片加代码", "![图](docs/a.png)\n\n```\nx\n```"],
    ["网站图片在界面上是链接文字", "![图](https://example.com/a.png)"],
    ["引用式写法的网站图片", "![图][1]\n\n[1]: https://example.com/a.png"],
  ])("%s：照常有复制", (_name, markdown) => expect(isImageOnlyAnswer(markdown)).toBe(false));
});
