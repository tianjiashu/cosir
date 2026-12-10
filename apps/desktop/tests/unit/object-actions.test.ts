import { beforeEach, describe, expect, it, vi } from "vitest";

import { ObjectAction, ObjectSubmenu, type ObjectMenuEntry } from "@/lib/object-actions/object-action";

vi.mock("@/lib/desktop-host", () => ({ desktopHost: { files: { reveal: vi.fn(() => Promise.resolve()), openExternally: vi.fn(() => Promise.resolve()), quickLook: vi.fn(() => Promise.resolve()) } } }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of("darwin") };
});
const transfer = vi.hoisted(() => ({
  saveAsAvailable: true,
  canCopyFiles: vi.fn(() => false),
  canSaveAs: vi.fn(() => transfer.saveAsAvailable),
  canDragOut: vi.fn(() => true),
  copyFilesToClipboard: vi.fn(),
  saveAs: vi.fn(),
  startFileDrag: vi.fn(),
}));
vi.mock("@/lib/desktop-host/file-transfer", () => transfer);
const clipboard = vi.hoisted(() => ({ copyText: vi.fn(() => Promise.resolve(true)) }));
vi.mock("@/lib/clipboard", () => clipboard);
vi.mock("@/lib/logging/frontend-log", () => ({ frontendLog: vi.fn() }));
vi.mock("@/lib/notify", () => ({ notify: { error: vi.fn(), success: vi.fn() } }));

const { ObjectActions } = await import("@/lib/object-actions/object-actions");
const { WorkspaceFileScope } = await import("@/lib/files/file-scope");
const workspace = WorkspaceFileScope.of(3, "/repo");

function context(reason: string | null = null) {
  return {
    conversation: { fileScope: workspace, unavailableReason: vi.fn(() => reason), add: vi.fn(() => Promise.resolve()) },
    links: { canOpenInBrowser: true, open: vi.fn(), openWebIn: vi.fn() },
    source: "test",
  };
}

const outline = (groups: readonly (readonly ObjectMenuEntry[])[]) => groups.map((group) => group.map((entry) => entry.label));
const find = (groups: readonly (readonly ObjectMenuEntry[])[], id: string) =>
  groups.flat().flatMap((entry) => (entry instanceof ObjectSubmenu ? [entry, ...entry.actions] : [entry])).find((entry) => entry.id === id) as ObjectAction;

describe("对象动作：一个对象一套动作", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    transfer.saveAsAvailable = true;
  });

  it("没有文件的图片：复制图片 · 另存为（取原图字节）· 作为图片添加到对话", async () => {
    const ctx = context();
    const actions = ObjectActions.forTarget({ kind: "image", src: "http://127.0.0.1/a.png", name: "a.png", file: null }, ctx);
    expect(outline(actions.groups)).toEqual([["复制图片", "另存为", "作为图片添加到对话"]]);
    find(actions.groups, "add-image-to-conversation").run();
    expect(ctx.conversation.add).toHaveBeenCalledWith(null, [{ kind: "image", src: "http://127.0.0.1/a.png", name: "a.png" }]);

    const bytes = new Uint8Array([1, 2, 3]);
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(bytes))));
    find(actions.groups, "save-as").run();
    await vi.waitFor(() => expect(transfer.saveAs).toHaveBeenCalledWith({ bytes, name: "a.png" }, { source: "test" }));
    vi.unstubAllGlobals();
  });

  it("对应着文件的图片：另存为按路径，再接文件那一组（不重复另存为）", () => {
    const ctx = context();
    const actions = ObjectActions.forTarget({ kind: "image", src: "http://x/a.png", name: "a.png", file: { kind: "workspace", path: "out/a.png", directory: false } }, ctx);
    expect(outline(actions.groups)).toEqual([
      ["复制图片", "另存为", "作为图片添加到对话"],
      ["作为文件添加到对话"],
      ["复制", "打开方式", "在访达中显示"],
    ]);
    find(actions.groups, "save-as").run();
    expect(transfer.saveAs).toHaveBeenCalledWith({ path: "/repo/out/a.png" }, { source: "test" });
    find(actions.groups, "file-browser").run();
    expect(ctx.links.open).toHaveBeenCalledWith({ kind: "workspace", path: "out/a.png", directory: false });
  });

  it("不能添加时图片项置灰并写出原因；宿主没有存储对话框时没有另存为", () => {
    transfer.saveAsAvailable = false;
    const actions = ObjectActions.forTarget({ kind: "image", src: "s", name: "a.png", file: null }, context("请先打开对话输入框"));
    expect(outline(actions.groups)).toEqual([["复制图片", "作为图片添加到对话"]]);
    expect(find(actions.groups, "add-image-to-conversation")).toMatchObject({ disabled: true, hint: "请先打开对话输入框" });
  });

  it("网址：内置浏览器 · 系统浏览器 · 复制链接；邮件地址保持邮件应用与复制地址", () => {
    const ctx = context();
    const web = { kind: "web", url: "https://x.dev/a", reach: "public", host: "x.dev" } as const;
    const actions = ObjectActions.forTarget({ kind: "link", target: web }, ctx);
    expect(outline(actions.groups)).toEqual([["在内置浏览器打开", "用系统浏览器打开", "复制链接"]]);
    find(actions.groups, "open-in-browser").run();
    expect(ctx.links.openWebIn).toHaveBeenCalledWith(web, "browser");
    const mail = ObjectActions.forTarget({ kind: "link", target: { kind: "web", url: "mailto:a@b.c", reach: "mail", host: null } }, ctx);
    expect(outline(mail.groups)).toEqual([["用邮件应用打开", "复制邮件地址"]]);
  });

  it("本机网页文件先给内置浏览器，再接文件那一组；调用方给的「打开」放最前；锚点没有动作", () => {
    const ctx = context();
    const page = { kind: "page", url: "file:///repo/a.html", path: "/repo/a.html", workspace: { kind: "workspace", path: "a.html", directory: false } } as const;
    const actions = ObjectActions.forTarget({ kind: "link", target: page }, { ...ctx, open: { label: "打开", run: vi.fn() } });
    expect(outline(actions.groups)[0]).toEqual(["打开"]);
    expect(outline(actions.groups)[1]).toEqual(["在内置浏览器打开"]);
    expect(outline(actions.groups)[2]).toEqual(["添加到对话"]);
    expect(ObjectActions.forTarget({ kind: "link", target: { kind: "anchor", id: "x" } }, ctx).empty).toBe(true);
    expect(ObjectActions.isActionable({ kind: "link", target: { kind: "anchor", id: "x" } })).toBe(false);
    expect(ObjectActions.isActionable({ kind: "link", target: page })).toBe(true);
  });
});
