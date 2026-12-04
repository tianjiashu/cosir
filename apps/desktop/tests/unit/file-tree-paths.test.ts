import { describe, expect, it } from "vitest";

import { ancestorsWithin, joinUnder } from "@/lib/files/file-tree-paths";

describe("文件浏览器的路径关系", () => {
  // 目的：工作区相对路径与本机绝对路径共用一套祖先规则；潜在缺陷：本机根被当成相对路径切，`/`、盘符根与 UNC 根拼出双斜杠。
  it("祖先从根开始、不含自身", () => {
    expect(ancestorsWithin("", "apps/backend/main.py")).toEqual(["", "apps", "apps/backend"]);
    expect(ancestorsWithin("", "main.py")).toEqual([""]);
    expect(ancestorsWithin("", "")).toEqual([""]);
    expect(ancestorsWithin("/Users/me", "/Users/me/a/b.md")).toEqual(["/Users/me", "/Users/me/a"]);
    expect(ancestorsWithin("/Users/me", "/Users/me")).toEqual(["/Users/me"]);
    expect(ancestorsWithin("/", "/tmp/x/a.md")).toEqual(["/", "/tmp", "/tmp/x"]);
    expect(ancestorsWithin("C:/", "C:/Users/a.txt")).toEqual(["C:/", "C:/Users"]);
    expect(ancestorsWithin("//server/share", "//server/share/a/b.txt")).toEqual(["//server/share", "//server/share/a"]);
  });

  it("根下按段拼接", () => {
    expect(joinUnder("", ["a", "b"])).toBe("a/b");
    expect(joinUnder("/", ["tmp"])).toBe("/tmp");
    expect(joinUnder("C:/", ["Users"])).toBe("C:/Users");
    expect(joinUnder("//server/share", ["a"])).toBe("//server/share/a");
  });
});
