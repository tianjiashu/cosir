import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { MAX_FILE_PATHS, MAX_SAVE_AS_BYTES, parseExistingPath, parseExistingPaths, parseSaveAsSource, parseThumbnailEdge } from "@/electron/main/files/file-params";
import { HostUserError } from "@/electron/main/host-user-error";

const existing = (name = "a.docx") => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "file-params-")), name);
  fs.writeFileSync(file, "x");
  return file;
};

// 目的：渲染进程给的入参只在宿主 `ipc.ts` 这一处校验；潜在缺陷：对不存在的路径照样调系统（用户看到「没反应」），
// 超大数组或超大字节拖住主进程，带分隔符的建议名把「存储为」的默认位置指到下载目录之外。
describe("文件通道的入参", () => {
  it("单个路径：只接受存在的绝对路径；缩略图边长限制在 16–1024", () => {
    const file = existing();
    expect(parseExistingPath(file)).toBe(file);
    expect(() => parseExistingPath("relative/a.docx")).toThrow(HostUserError);
    expect(() => parseExistingPath(`${file}.gone`)).toThrow("文件已不存在");
    expect(() => parseExistingPath(42)).toThrow("文件路径不合法");
    expect(parseThumbnailEdge(272)).toBe(272);
    for (const edge of [8, 2048, 1.5, "272"]) expect(() => parseThumbnailEdge(edge)).toThrow("缩略图尺寸不合法");
  });

  it("路径列表：1 到上限个存在的绝对路径，重复的只留一个，任何一项不合法整体拒绝", () => {
    const a = existing("a.txt");
    const directory = path.dirname(existing("b.txt"));
    expect(parseExistingPaths([a, directory, a])).toEqual([a, directory]);
    expect(() => parseExistingPaths([])).toThrow("文件列表不合法");
    expect(() => parseExistingPaths(a)).toThrow("文件列表不合法");
    expect(() => parseExistingPaths(Array.from({ length: MAX_FILE_PATHS + 1 }, () => a))).toThrow("文件列表不合法");
    expect(() => parseExistingPaths([a, "relative.txt"])).toThrow("文件路径不合法");
    expect(() => parseExistingPaths([a, `${a}.gone`])).toThrow("文件已不存在");
  });

  it("另存为：路径来源须存在；字节来源有上限，建议名只能是单纯的文件名", () => {
    const file = existing();
    expect(parseSaveAsSource({ path: file })).toEqual({ path: file });
    expect(() => parseSaveAsSource({ path: "a.docx" })).toThrow("文件路径不合法");
    const bytes = new Uint8Array([1, 2, 3]);
    expect(parseSaveAsSource({ bytes, name: " 截图.png " })).toEqual({ bytes, name: "截图.png" });
    for (const name of ["", "  ", ".", "..", "../x.png", "a/b.png", "a\\b.png", "a\0.png", "x".repeat(256), 3]) {
      expect(() => parseSaveAsSource({ bytes, name })).toThrow("文件名不合法");
    }
    expect(() => parseSaveAsSource({ bytes: [1, 2, 3], name: "a.png" })).toThrow("另存为参数不合法");
    expect(() => parseSaveAsSource({ bytes: { byteLength: 1 } as unknown, name: "a.png" })).toThrow("另存为参数不合法");
    // 不真的分配 100MB：只要 byteLength 超限就拒绝。
    const huge = new Uint8Array(new ArrayBuffer(MAX_SAVE_AS_BYTES + 1));
    expect(() => parseSaveAsSource({ bytes: huge, name: "a.bin" })).toThrow("内容太大");
    for (const value of [null, "a.png", [file]]) expect(() => parseSaveAsSource(value)).toThrow("另存为参数不合法");
  });
});
