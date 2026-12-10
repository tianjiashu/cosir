import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 对象右键菜单（`ObjectContextMenu`）靠可点元素登记「指向什么」（`lib/object-actions/object-targets`），不从 DOM 文字反推。
 * 这里扫所有会点击打开对象的内容面：点击时经打开器打开链接目标（`links.open(…)` / `opener.open(…)`）的文件，必须同时
 * 登记对象，否则右键这个对象没有它自己的那一层（漏登记不会报错，只会静默少一层菜单）。
 */
const ROOT = path.resolve(__dirname, "../..");
const SCANNED_DIRS = [
  "components/conversation",
  "components/links",
  "components/image",
  "components/workspace-references",
  "components/deliverables",
  "components/conversation-aside",
  "components/outputs",
  "components/workspace-files",
  "components/local-files",
  "components/browser",
  "components/terminal",
  "components/composer",
  "components/files",
];

/** 点击打开但不是对话内对象、不需要右键目标的文件（写明理由）。 */
const ALLOWED: Record<string, string> = {};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return name.endsWith(".tsx") ? [full] : [];
  });
}

describe("点击打开对象的内容面都登记了对象", () => {
  it("用打开器打开目标的文件同时调用 objectTargetRef", () => {
    const offenders = SCANNED_DIRS.flatMap((dir) => files(path.join(ROOT, dir)))
      .map((file) => ({ file: path.relative(ROOT, file), text: readFileSync(file, "utf8") }))
      // 登记有两种写法：直接用 `objectTargetRef`，或交给代为登记的组件（`CallOpenButton` 的 `objectTarget`）。
      .filter(({ file, text }) => /onClick=\{[^}]*\b(links|opener|link)\.open\(/.test(text)
        && !/objectTargetRef|objectTarget=\{/.test(text) && !(file in ALLOWED))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });
});

/**
 * 登记了对象的元素，对象指向文件时就该能拖出（拖到访达、其他应用，拖回输入框即添加到对话）：登记对象的文件同时接
 * `useObjectDrag` / `fileDragProps`（非文件对象它们自己给「不可拖」）。漏接不会报错，只是这一处拖不出，和别处不一致。
 */
const DRAG_EXEMPT: Record<string, string> = {
  "components/conversation/tools/call-views/detail-parts.tsx": "只登记网址对象（外链行），网址不是文件",
  "components/conversation/tools/call-views/browser-page-view.tsx": "只登记标签网址，不是文件",
  "components/conversation/tools/configuration-proposal/secret-slot.tsx": "只登记帮助网址，不是文件",
  "components/conversation/tools/terminal-output/omitted-notice.tsx": "「在文件夹中显示」的动作按钮，文件本身由输出阅读器呈现",
  "components/conversation/tools/call-open-button.tsx": "行尾「打开」按钮；同一个文件在行里的路径链接可拖",
};

describe("登记了对象的元素能拖出文件", () => {
  it("调用 objectTargetRef 的文件同时接 useObjectDrag 或 fileDragProps", () => {
    const offenders = SCANNED_DIRS.flatMap((dir) => files(path.join(ROOT, dir)))
      .map((file) => ({ file: path.relative(ROOT, file), text: readFileSync(file, "utf8") }))
      .filter(({ file, text }) => /objectTargetRef\(/.test(text) && !/useObjectDrag|fileDragProps/.test(text) && !(file in DRAG_EXEMPT))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });
});
