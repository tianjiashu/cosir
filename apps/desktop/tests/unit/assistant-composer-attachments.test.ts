import { describe, expect, it, vi } from "vitest";

// 桌面宿主给出本机路径；名字以 clipboard 开头的文件模拟剪贴板里的内存数据（没有路径）。
vi.mock("@/lib/desktop-host", () => ({
  desktopHost: {
    files: { pathOf: (file: File) => (file.name.startsWith("clipboard") ? "" : `/workspace/${file.name}`) },
  },
}));

vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));

import { ComposerImages } from "@/components/composer/composer-images";
import { addComposerFiles } from "@/components/composer/assistant-composer-attachments";

// 回到 node 默认的 fetch：对话里的图片按地址取字节，测试里用 data 地址代替附件地址。
const PNG_DATA = "data:image/png;base64,iVBORw0KGgo=";

const textFile = (name: string) => new File([], name, { type: "text/plain" });
const pngFile = (name: string) => new File([], name, { type: "image/png" });
/** 草稿里已有 `existing` 张图片的真实 `ComposerImages`，只替换底层 composer；数量随添加增加，与 runtime 一致。 */
const sink = (add: (file: File) => void | Promise<void>, existing = 0) => {
  const attachments = Array.from({ length: existing }, () => ({ type: "image" }));
  return new ComposerImages(() => ({
    getState: () => ({ attachments }),
    addAttachment: async (file: File) => { await add(file); attachments.push({ type: "image" }); },
  }) as never);
};

describe("统一 Composer 附件接入", () => {
  it("本机普通文件直接产出文件胶囊，图片只进入图片附件集合", async () => {
    const image = new File(["image"], "photo.png", { type: "image/png" });
    const addImage = vi.fn();
    const result = await addComposerFiles([textFile("notes.md"), image], { images: sink(addImage), isCurrent: () => true, workspaceRoot: null });

    expect(addImage).toHaveBeenCalledExactlyOnceWith(image);
    expect(result.problems).toEqual([]);
    expect(result.capsules).toEqual([{ kind: "file", path: "/workspace/notes.md" }]);
  });

  it("在入口拒绝没有本机路径的普通文件和不支持的图片", async () => {
    const addImage = vi.fn();
    const result = await addComposerFiles([
      textFile("clipboard.md"),
      new File([], "scan.bmp", { type: "image/bmp" }),
    ], { images: sink(addImage), isCurrent: () => true, workspaceRoot: null });
    expect(addImage).not.toHaveBeenCalled();
    expect(result).toEqual({ capsules: [], problems: [
      { name: "clipboard.md", reason: "local-path-required" },
      { name: "scan.bmp", reason: "unsupported-image" },
    ] });
  });

  // 目的：协议支持的四种格式都按图片接入，没有 MIME 时按扩展名认；潜在缺陷：GIF/WebP 被当成不支持的图片在入口拦下。
  it("GIF 与 WebP 进入图片集合，MIME 缺失时按扩展名认", async () => {
    const addImage = vi.fn();
    const result = await addComposerFiles([
      new File(["gif"], "animation.gif", { type: "image/gif" }),
      new File(["webp"], "photo.webp", { type: "image/webp" }),
      new File(["gif"], "no-mime.gif", { type: "" }),
    ], { images: sink(addImage), isCurrent: () => true, workspaceRoot: null });

    expect(addImage.mock.calls.map(([file]) => file.name)).toEqual(["animation.gif", "photo.webp", "no-mime.gif"]);
    expect(result).toEqual({ capsules: [], problems: [] });
  });

  it("图片添加失败不阻断其他文件，并返回明确问题", async () => {
    const result = await addComposerFiles([
      new File([], "failed.png", { type: "image/png" }), textFile("accepted.md"),
    ], { images: sink(async () => { throw new Error("adapter failed"); }), isCurrent: () => true, workspaceRoot: null });
    expect(result.capsules).toEqual([{ kind: "file", path: "/workspace/accepted.md" }]);
    expect(result.problems).toEqual([{ name: "failed.png", reason: "add-failed" }]);
  });

  it("会话在异步添加期间失效后，停止处理并丢弃待插入胶囊", async () => {
    let current = true;
    const addImage = vi.fn(async () => { current = false; });
    const result = await addComposerFiles([
      textFile("first.md"), new File([], "photo.png", { type: "image/png" }), textFile("last.md"),
    ], { images: sink(addImage), isCurrent: () => current, workspaceRoot: null });
    expect(result).toEqual({ capsules: [], problems: [] });
    expect(addImage).toHaveBeenCalledTimes(1);
  });

  // 目的：超量图片在添加入口就被拦下；潜在缺陷：选了超量图片，发送时逐张上传完才被后端整条拒绝。
  it("超出单条消息图片上限的图片按顺序跳过，普通文件不受影响", async () => {
    const addImage = vi.fn();
    const result = await addComposerFiles([
      pngFile("a.png"), pngFile("b.png"), textFile("notes.md"), pngFile("c.png"),
    ], { images: sink(addImage, 18), isCurrent: () => true, workspaceRoot: null });
    expect(addImage.mock.calls.map(([file]) => file.name)).toEqual(["a.png", "b.png"]);
    expect(result.capsules).toEqual([{ kind: "file", path: "/workspace/notes.md" }]);
    expect(result.problems).toEqual([{ name: "c.png", reason: "image-limit" }]);
  });

  // 目的：拖进来的工作区文件对模型和界面都是工作区里的那个文件；潜在缺陷：被当成工作区外的 <file> 绝对路径发出。
  it("路径落在当前工作区里的文件成为工作区引用，工作区外的仍是本机文件", async () => {
    const result = await addComposerFiles([textFile("notes.md")], { images: sink(vi.fn()), isCurrent: () => true, workspaceRoot: "/workspace" });
    expect(result.capsules).toEqual([{ kind: "ref", path: "notes.md" }]);
    const outside = await addComposerFiles([textFile("notes.md")], { images: sink(vi.fn()), isCurrent: () => true, workspaceRoot: "/work" });
    expect(outside.capsules).toEqual([{ kind: "file", path: "/workspace/notes.md" }]);
  });

  // 目的：对话里已有的图片能加进输入框且守同一个上限；潜在缺陷：按地址加入的图片绕过 20 张上限或取图失败时静默。
  it("对话里的图片按地址取原图字节加入图片集合，守同一上限，取图失败记为添加失败", async () => {
    const addImage = vi.fn();
    const result = await addComposerFiles([
      { kind: "image", src: "data:image/svg+xml,%3Csvg%2F%3E", name: "chart.svg" },
      { kind: "image", src: "http://127.0.0.1:9/missing.png", name: "gone.png" },
      { kind: "image", src: PNG_DATA, name: "reply.png" },
      { kind: "image", src: PNG_DATA, name: "over.png" },
    ], { images: sink(addImage, 19), isCurrent: () => true, workspaceRoot: null });
    expect(addImage.mock.calls.map(([file]) => [file.name, file.type])).toEqual([["reply.png", "image/png"]]);
    expect(result.problems).toEqual([
      { name: "chart.svg", reason: "unsupported-image" },
      { name: "gone.png", reason: "add-failed" },
      { name: "over.png", reason: "image-limit" },
    ]);
  });
});
