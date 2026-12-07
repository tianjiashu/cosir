import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 流式淡入只有一个落点：`MarkdownText` 用 `components/markdown/stream-reveal.tsx` 的参数，并经 `StreamRevealScope`
 * 定挂载基线（挂载时已有的字算已显示）。这里扫源码，禁止别处再给 Streamdown 开 `animated`：
 * 动画进度存在组件实例里，绕过基线的渲染面一重挂就会把已经显示过的字整段重新淡入一遍。
 */
const ROOT = path.resolve(__dirname, "../..");
const SOURCE_DIRS = ["components", "lib", "src"];
const REVEAL_OWNER = "components/markdown/markdown-text.tsx";

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

const sources = SOURCE_DIRS.flatMap((dir) => files(path.join(ROOT, dir))).map((file) => ({
  file: path.relative(ROOT, file),
  text: readFileSync(file, "utf8"),
}));

describe("流式淡入：只有一个落点", () => {
  it("只有 MarkdownText 给 Streamdown 开淡入", () => {
    const offenders = sources.flatMap(({ file, text }) =>
      text.split("\n").flatMap((line, index) => (/\banimated=\{/.test(line) && file !== REVEAL_OWNER ? [`${file}:${index + 1}`] : [])),
    );
    expect(offenders).toEqual([]);
  });

  it("开淡入的地方套着挂载基线", () => {
    const owner = sources.find(({ file }) => file === REVEAL_OWNER)!.text;
    expect(owner).toContain("animated={STREAM_REVEAL}");
    expect(owner).toContain("<StreamRevealScope>");
  });

  it("块组件把基线落到插件上", () => {
    const block = sources.find(({ file }) => file === "components/markdown/markdown-source-block.tsx")!.text;
    expect(block).toContain("useRevealBaseline(props.animatePlugin)");
  });
});
