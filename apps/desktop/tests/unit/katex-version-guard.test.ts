import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * KaTeX 的样式由应用引入（`markdown-rendering-config.ts`），公式的 HTML 由 rehype-katex 生成，两边各自解析依赖。
 * 大版本之间类名会变，版本对不上时样式静默失效：曾装成 0.18 的样式配 0.16 的 HTML，所有上下标都不缩小。
 */
const ROOT = path.resolve(__dirname, "../..");

/** `katex` 从某个目录起按 Node 的规则向上找到的那一份的版本。 */
function katexVersionFrom(directory: string): string {
  const manifest = createRequire(path.join(directory, "index.js")).resolve("katex/package.json");
  return (JSON.parse(readFileSync(manifest, "utf8")) as { version: string }).version;
}

describe("KaTeX 版本", () => {
  it("应用引入的样式与生成公式的库是同一个版本", () => {
    expect(katexVersionFrom(ROOT)).toBe(katexVersionFrom(path.join(ROOT, "node_modules/rehype-katex")));
  });
});
