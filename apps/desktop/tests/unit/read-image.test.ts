import { afterEach, describe, expect, it, vi } from "vitest";

const frontendLog = vi.hoisted(() => vi.fn());
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog }));

import { userErrorMessage } from "@/lib/errors/user-error-message";
import { readImage } from "@/lib/image/read-image";

afterEach(() => {
  vi.unstubAllGlobals();
  frontendLog.mockClear();
});

// 目的：复制、另存、添加到对话共用的读图；潜在缺陷：读不到本机网页的图片时说成「无法连接本机后端」，把人引去查后端。
describe("readImage", () => {
  it("给出字节与响应里的类型", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/webp" } })));
    const image = await readImage("http://127.0.0.1:5173/a.webp");
    expect([image.size, image.type]).toEqual([3, "image/webp"]);
  });

  it.each([
    ["连不上", () => Promise.reject(new TypeError("Failed to fetch"))],
    ["404", () => Promise.resolve(new Response("", { status: 404 }))],
  ])("%s：提示说的是图片读不到，原始错误进日志", async (_name, respond) => {
    vi.stubGlobal("fetch", vi.fn(respond));
    const error = await readImage("http://127.0.0.1:5173/a.png").catch((reason: unknown) => reason);
    expect(userErrorMessage(error, "兜底")).toMatch(/^读取图片失败/);
    expect(frontendLog).toHaveBeenCalledWith("WARNING", "image_read_failed", expect.any(String), { data: { src: "http://127.0.0.1:5173/a.png" }, error: expect.any(Error) });
  });
});
