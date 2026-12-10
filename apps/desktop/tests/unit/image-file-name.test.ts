import { describe, expect, it } from "vitest";

import { parseSaveAsSource } from "@/electron/main/files/file-params";
import { imageFileName } from "@/lib/files/file-name";

// 目的：任何来源的图片名字都能存，扩展名是图片的真实类型；每个结果都交给宿主真正的参数校验，两端的约定不会各改各的。
// 潜在缺陷：名字里的 `/`、超长标题被宿主拒绝；「Next.js」「draw.io」被当成已有扩展名，存出打不开的文件。
describe("imageFileName", () => {
  it.each([
    ["图片-1", "image/png", "图片-1.png"],
    ["网页截图", "image/jpeg", "网页截图.jpg"],
    ["photo.JPEG", "image/jpeg", "photo.JPEG"],
    ["a.png", "image/png; charset=x", "a.png"],
    ["chart.svg", "image/svg+xml", "chart.svg"],
    ["draw.io", "image/png", "draw.io.png"],
    ["a.bmp", "image/png", "a.bmp.png"],
    ["img/draw 图片", "image/png", "img-draw 图片.png"],
    ["C:\\x\\a.png", "image/png", "C-x-a.png"],
    ["a:b*?\"<>|c", "image/webp", "a-b-c.webp"],
    ["../..", "image/png", "图片.png"],
    ["", "image/png", "图片.png"],
    ["/", null, "图片"],
    ["a.png", null, "a.png"],
    ["a", "image/x-icon", "a"],
    [`${"长".repeat(300)}.png`, "image/png", `${"长".repeat(80)}.png`],
  ])("%j（%s）→ %s", (name, contentType, expected) => {
    const fileName = imageFileName(name, contentType);
    expect(fileName).toBe(expected);
    expect(parseSaveAsSource({ bytes: new Uint8Array(1), name: fileName })).toMatchObject({ name: fileName });
  });
});
