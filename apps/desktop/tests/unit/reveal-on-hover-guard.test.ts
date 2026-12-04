import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 「悬停才出现」只有一处实现（globals.css 的 `data-reveal-scope` / `data-reveal` / `data-reveal-conceal`）。这里扫源码，
 * 禁止再手写这条规则：手写的版本曾反复漏掉「鼠标点过不算」（`focus-within` 让点过的按钮一直显示）或触屏规则。
 */
const ROOT = path.resolve(__dirname, "../..");
const SOURCE_DIRS = ["components", "lib", "src", "styles"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(tsx?|css)$/.test(name) ? [full] : [];
  });
}

const sources = SOURCE_DIRS.flatMap((dir) => files(path.join(ROOT, dir))).map((file) => ({
  file: path.relative(ROOT, file),
  text: readFileSync(file, "utf8"),
}));

/** 与显隐无关的 `:focus-within`（聚焦时的外框高亮、引用胶囊的 × 变深）。 */
const FOCUS_WITHIN_ALLOWED = new Set(["components/composer/composer-surface.tsx", "components/ui/input-group.tsx", "components/configuration/appearance/appearance-panel.tsx"]);

function offenders(pattern: RegExp, allowed: (file: string, line: string) => boolean = () => false): string[] {
  return sources.flatMap(({ file, text }) =>
    text.split("\n").flatMap((line, index) => (pattern.test(line) && !allowed(file, line) ? [`${file}:${index + 1}`] : [])),
  );
}

describe("悬停才出现：只有一处实现", () => {
  it("不用 Tailwind 分组手写显隐", () => {
    expect(offenders(/group-(hover|focus-within|focus-visible|has-\[:focus-visible\])(\/[\w-]+)?:(opacity-|visible|invisible)/)).toEqual([]);
  });

  it("不用 focus-within 判断显隐（鼠标点过也算）", () => {
    expect(offenders(/focus-within/, (file, line) =>
      FOCUS_WITHIN_ALLOWED.has(file)
      || line.includes("cosir-inline-token")
      || (file === "styles/globals.css" && line.trimStart().startsWith("*")),
    )).toEqual([]);
  });

  it("CSS 不手写「悬停所在区域时显示」", () => {
    // globals.css 里规则本身（`:scope:is(:hover, …)`）除外。
    expect(offenders(/:is\(:hover/, (file, line) => !file.endsWith(".css") || (file === "styles/globals.css" && line.includes(":scope")))).toEqual([]);
  });
});
