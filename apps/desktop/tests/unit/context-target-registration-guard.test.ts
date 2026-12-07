import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 对话右键菜单靠可点元素登记「指向什么」（`lib/context-menu/context-targets`），不从 DOM 文字反推。这里扫对话会出现的
 * 组件：点击时经打开器打开链接目标（`links.open(…)` / `opener.open(…)`）的文件，必须同时登记右键目标，否则右键这个
 * 对象只出现消息层、没有它自己的那一层（漏登记不会报错，只会静默少一层菜单）。
 */
const ROOT = path.resolve(__dirname, "../..");
const SCANNED_DIRS = ["components/conversation", "components/links", "components/image", "components/workspace-references", "components/deliverables"];

/** 点击打开但不是对话内对象、不需要右键目标的文件（写明理由）。 */
const ALLOWED: Record<string, string> = {};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return name.endsWith(".tsx") ? [full] : [];
  });
}

describe("对话里点击打开链接的对象都登记了右键目标", () => {
  it("用打开器打开目标的文件同时调用 contextTargetRef", () => {
    const offenders = SCANNED_DIRS.flatMap((dir) => files(path.join(ROOT, dir)))
      .map((file) => ({ file: path.relative(ROOT, file), text: readFileSync(file, "utf8") }))
      // 登记有两种写法：直接用 `contextTargetRef`，或交给代为登记的组件（`CallOpenButton` 的 `contextTarget`）。
      .filter(({ file, text }) => /onClick=\{[^}]*\b(links|opener|link)\.open\(/.test(text)
        && !/contextTargetRef|contextTarget=\{/.test(text) && !(file in ALLOWED))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });
});
