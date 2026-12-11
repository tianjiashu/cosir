import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import { LocalFileScope, WorkspaceFileScope } from "@/lib/files/file-scope";
import { HttpError } from "@/lib/http/http-error";
import { isKnownMissing, presenceKeys, provesMissing, type PresenceState } from "@/lib/links/known-missing-target";
import { queryKeys } from "@/lib/query/query-keys";

const missing = new HttpError("文件不存在", { status: 404, code: "FILE_NOT_FOUND" });
const gone = (at: number): PresenceState => ({ status: "error", error: missing, dataUpdatedAt: 0, errorUpdatedAt: at });
const found = (at: number): PresenceState => ({ status: "success", error: null, dataUpdatedAt: at, errorUpdatedAt: 0 });

// 目的：「已确认不存在」只有一条规则，链接与交付物对同一个文件说法一致；潜在缺陷：本机文件经交付物现读确认不存在后，
// 正文里指向它的链接仍可点（两边记在不同的键上）；或一条旧的「不存在」压过后来读到的文件，文件回来了仍是灰的。
describe("presenceKeys", () => {
  const workspace = WorkspaceFileScope.of(7, "/w");

  const keys = (scope: WorkspaceFileScope | LocalFileScope, path: string) => [queryKeys.fileEntry(scope, path), queryKeys.fileInfo(scope, path)];

  it("文件、文件夹与本机网页都认点击验证与现读两条；没有存在性可查的没有", () => {
    expect(presenceKeys({ kind: "workspace", path: "a.md", directory: false }, workspace)).toEqual(keys(workspace, "a.md"));
    expect(presenceKeys({ kind: "workspace", path: "src", directory: true }, workspace)).toEqual(keys(workspace, "src"));
    expect(presenceKeys({ kind: "local-path", path: "/x/a.png" }, workspace)).toEqual(keys(LocalFileScope.instance, "/x/a.png"));
    const page = { kind: "page" as const, url: "file:///w/r.html", path: "/w/r.html" };
    expect(presenceKeys({ ...page, workspace: { kind: "workspace", path: "r.html", directory: false } }, workspace)).toEqual(keys(workspace, "r.html"));
    expect(presenceKeys({ ...page, workspace: null }, workspace)).toEqual(keys(LocalFileScope.instance, "/w/r.html"));
    expect(presenceKeys({ kind: "workspace", path: "a.md", directory: false }, null)).toEqual([]);
    expect(presenceKeys({ kind: "anchor", id: "x" }, workspace)).toEqual([]);
  });
});

describe("provesMissing", () => {
  it("以最近更新的那条为准", () => {
    expect(provesMissing([gone(2), found(1)])).toBe(true);
    expect(provesMissing([gone(1), found(2)])).toBe(false);
    expect(provesMissing([undefined, gone(1)])).toBe(true);
    expect(provesMissing([])).toBe(false);
  });

  it("只认「不存在」，无权限不算", () => {
    const denied: PresenceState = { status: "error", error: new HttpError("拒绝", { status: 403 }), dataUpdatedAt: 0, errorUpdatedAt: 1 };
    expect(provesMissing([denied])).toBe(false);
  });
});

describe("isKnownMissing", () => {
  it("交付物现读留下的「不存在」让同一本机文件的链接也不可点", () => {
    const client = new QueryClient();
    const key = queryKeys.fileInfo(LocalFileScope.instance, "/x/a.png");
    client.getQueryCache().build(client, { queryKey: key }).setState({ status: "error", error: missing, errorUpdatedAt: 1 });
    expect(isKnownMissing(client, { kind: "local-path", path: "/x/a.png" }, null)).toBe(true);
    expect(isKnownMissing(client, { kind: "local-path", path: "/x/b.png" }, null)).toBe(false);
  });
});
