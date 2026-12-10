import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostPlatformId } from "@/electron/shared/host-contract";

// 路径写法按平台定（`LocalPath`）：每个用例显式声明平台，缺省 Linux，不随跑测试的机器变。
const host = vi.hoisted(() => ({ platform: "linux" as HostPlatformId }));
vi.mock("@/lib/host-platform/current-platform", async () => {
  const { HostPlatform } = await import("@/electron/shared/host-platform");
  return { currentPlatform: () => HostPlatform.of(host.platform) };
});

import { deliveredFileRef } from "@/components/deliverables/use-deliverable-file";
import { LocalFileScope, WorkspaceFileScope } from "@/lib/files/file-scope";
import { resolveDeliverable } from "@/lib/links/resolve-link";
import { deliveredDirectory, deliveredFile, deliveredUrl } from "./transport-fixtures";

afterEach(() => {
  host.platform = "linux";
});

const workspace = WorkspaceFileScope.of(7, "/w");

// 目的：交付物「是哪个文件、从哪读」只有一条规则，工作区内外都读得到；潜在缺陷：工作区外的文件不现读（没有缩略图、
// 删了不置灰），工作区内的文件绕开工作区来源（与文件浏览器分两份缓存与监听），或 Windows 原生写法直接当本机路径用。
describe("deliveredFileRef", () => {
  it("工作区内的文件读当前工作区，位置与打开目标一致", () => {
    const deliverable = deliveredFile("src/a.png", { kind: "image" });
    const file = deliveredFileRef(deliverable, workspace);
    expect(file?.location).toEqual({ kind: "workspace", path: "src/a.png", directory: false });
    expect(file?.source).toBe(workspace.source("src/a.png"));
    expect(resolveDeliverable(deliverable, { workspaceRoot: "/w" })).toEqual(file?.location);
  });

  it("工作区外的文件读本机来源", () => {
    const file = deliveredFileRef(deliveredFile(null, { absolutePath: "/x/c.png", kind: "image" }), workspace);
    expect(file?.location).toEqual({ kind: "local-path", path: "/x/c.png" });
    expect(file?.source).toBe(LocalFileScope.instance.source("/x/c.png"));
  });

  it("没有工作区的界面里，工作区内的文件按本机路径读", () => {
    const file = deliveredFileRef(deliveredFile("a.md", { absolutePath: "/w/a.md" }), null);
    expect(file?.source).toBe(LocalFileScope.instance.source("/w/a.md"));
  });

  it("Windows 的原生写法换成本机唯一写法", () => {
    host.platform = "win32";
    const file = deliveredFileRef(deliveredFile(null, { absolutePath: String.raw`D:\shots\a.png`, kind: "image" }), workspace);
    expect(file?.source.path).toBe("D:/shots/a.png");
  });

  it("目录与网址不现读", () => {
    expect(deliveredFileRef(deliveredDirectory("dist"), workspace)).toBeNull();
    expect(deliveredFileRef(deliveredUrl("http://localhost:5173/"), workspace)).toBeNull();
  });
});
