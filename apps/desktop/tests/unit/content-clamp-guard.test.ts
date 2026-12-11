import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { CLAMP_TOGGLE_HEIGHT, worthClamping } from "@/lib/layout/content-clamp";

/**
 * 长内容收起只有一处实现（`components/ui/clamped-content.tsx`）。曾有五处用三种办法各自判断：拿 `scrollHeight` 比会把公式的
 * 留白当成没显示完，按字数猜会在放得下时也给按钮。
 */
const ROOT = path.resolve(__dirname, "../..");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

const sources = ["components", "hooks", "lib", "src"].flatMap((dir) => files(path.join(ROOT, dir)))
  .map((file) => ({ file: path.relative(ROOT, file), text: readFileSync(file, "utf8") }));
const offenders = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file);

describe("长内容收起", () => {
  it("连同按钮还不比全文矮就不收起", () => {
    expect(worthClamping(240 + CLAMP_TOGGLE_HEIGHT, 240)).toBe(false);
    expect(worthClamping(240 + CLAMP_TOGGLE_HEIGHT + 1, 240)).toBe(true);
  });

  it("不另拿 scrollHeight 与 clientHeight 比来判断截没截", () => {
    expect(offenders(/scrollHeight\s*>=?|clientHeight[^;\n]*<=?[^;\n]*scrollHeight/)).toEqual([]);
  });

  it("「显示全部」按钮只由 ClampedContent 画", () => {
    expect(offenders(/[>"]\s*显示全部\s*[<"]/)).toEqual(["components/ui/clamped-content.tsx"]);
  });
});
