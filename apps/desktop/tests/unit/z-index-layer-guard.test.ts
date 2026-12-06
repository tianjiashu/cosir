import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 层级只用 globals.css 里的命名档位（`--z-index-*`，规则写在档位定义旁）。这里扫源码：
 *
 * - 不写裸数字层级：各处各写一个数、再靠页面先后顺序暗中定胜负，曾让对话里表格的悬浮按钮（10）盖住没有层级的输入框。
 * - 用到的档位必须有定义：Tailwind 遇到未定义的 `z-<名字>` 不生成任何样式，写错名字层级会静默消失。
 *
 * 守卫只管「用档位」；内容区有没有隔离（`isolate`）机器判断不了，由档位注释的规则与 e2e 守着。
 */
const ROOT = path.resolve(__dirname, "../..");
const SOURCE_DIRS = ["components", "lib", "src", "styles"];
const THEME_FILE = "styles/globals.css";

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

/** 带理由的例外：`file` 里含 `line` 片段的那一行。 */
const ALLOWED: { file: string; line: string; reason: string }[] = [
  {
    file: "components/new-conversation/backdrop.css",
    line: "z-index: -1;",
    reason: "点阵背景垫在已隔离容器自身的内容之下，只在容器内比较，不参与档位",
  },
];

const allowed = (file: string, line: string) => ALLOWED.some((entry) => entry.file === file && line.includes(entry.line));

function offenders(pattern: RegExp): string[] {
  return sources.flatMap(({ file, text }) =>
    text.split("\n").flatMap((line, index) => (pattern.test(line) && !allowed(file, line) ? [`${file}:${index + 1}`] : [])),
  );
}

const definedLayers = new Set(
  [...readFileSync(path.join(ROOT, THEME_FILE), "utf8").matchAll(/--z-index-([a-z]+):/g)].map((match) => match[1]),
);

describe("层级只用命名档位", () => {
  it("档位定义存在", () => {
    expect([...definedLayers]).toEqual(expect.arrayContaining(["raised", "sticky", "overlay"]));
  });

  it("Tailwind 类不写数字或任意值层级", () => {
    expect(offenders(/(?<![\w-])-?z-(\d|\[)/)).toEqual([]);
  });

  it("CSS 与内联样式不写数字层级", () => {
    expect(offenders(/(?<![\w-])z-index:\s*-?\d|zIndex:\s*-?\d/)).toEqual([]);
  });

  it("用到的档位都有定义", () => {
    const undefinedUses = sources.flatMap(({ file, text }) =>
      text.split("\n").flatMap((line, index) =>
        [...line.matchAll(/(?<![\w-])z-([a-z][a-z-]*)/g), ...line.matchAll(/var\(--z-index-([a-z]+)\)/g)]
          .map((match) => match[1])
          // `z-index…` 是属性名或提到它的文字（含本守卫的文件名），不是档位。
          .filter((name) => !name.startsWith("index") && name !== "auto" && !definedLayers.has(name))
          .map((name) => `${file}:${index + 1} z-${name}`),
      ),
    );
    expect(undefinedUses).toEqual([]);
  });
});
