import { QueryObserver } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

const getFileEntry = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/workspace-files", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/workspace-files")>()),
  getFileEntry,
}));
const info = vi.hoisted(() => vi.fn());
vi.mock("@/lib/notify", () => ({ notify: { info } }));

import { WorkspaceFileScope } from "@/lib/files/file-scope";
import { verifyEntry } from "@/lib/files/verify-entry";
import { HttpError } from "@/lib/http/http-error";
import { forgetMissing, isKnownMissing } from "@/lib/links/known-missing-target";
import { createQueryClient } from "@/lib/query/query-client";
import { queryKeys } from "@/lib/query/query-keys";

const scope = WorkspaceFileScope.of(7, "/repo");
const gone = () => new HttpError("文件不存在", { status: 404, code: "FILE_NOT_FOUND" });
const current = () => true;

beforeEach(() => { getFileEntry.mockReset(); info.mockReset(); });

describe("verifyEntry", () => {
  // 目的：点了之后切会话、滚走都不影响这次点击的结果；潜在缺陷：链接卸载带走请求，不存在的被当成文件打开、也没有提示。
  it("等回答期间链接卸载，照样得到后端的答案", async () => {
    const client = createQueryClient();
    const link = new QueryObserver(client, { queryKey: queryKeys.fileEntry(scope, "gone.md"), enabled: false });
    const unmount = link.subscribe(() => {});
    let fail!: () => void;
    getFileEntry.mockImplementation(() => new Promise((_resolve, reject) => { fail = () => reject(gone()); }));
    const verdict = verifyEntry(client, scope.source("gone.md"), current);
    await vi.waitFor(() => expect(getFileEntry).toHaveBeenCalled());
    unmount();
    fail();
    await expect(verdict).resolves.toBe("missing");
    expect(info).toHaveBeenCalledExactlyOnceWith("文件不存在：gone.md");
  });

  it("问不到后端时按写法猜，不说成不存在", async () => {
    getFileEntry.mockRejectedValue(new HttpError("拒绝", { status: 403, code: "FILE_ACCESS_DENIED" }));
    await expect(verifyEntry(createQueryClient(), scope.source("src"), current, true)).resolves.toBe("directory");
    await expect(verifyEntry(createQueryClient(), scope.source("a.md"), current)).resolves.toBe("file");
    expect(info).not.toHaveBeenCalled();
  });

  it("已被后来的操作取代时不提示", async () => {
    getFileEntry.mockRejectedValue(gone());
    await expect(verifyEntry(createQueryClient(), scope.source("gone.md"), () => false)).resolves.toBe("superseded");
    expect(info).not.toHaveBeenCalled();
  });
});

// 目的：点早了的路径，文件写出来以后能恢复可点；潜在缺陷：同一路径在之后的回复里一直是死文字。
it("忘掉不存在后恢复可点、不主动重问；仍在的不受影响", async () => {
  const client = createQueryClient();
  const target = { kind: "workspace" as const, path: "out/r.html", directory: false };
  getFileEntry.mockRejectedValue(gone());
  await verifyEntry(client, scope.source(target.path), current);
  expect(isKnownMissing(client, target, scope)).toBe(true);
  const link = new QueryObserver(client, { queryKey: queryKeys.fileEntry(scope, target.path), enabled: false });
  const unmount = link.subscribe(() => {});
  forgetMissing(client);
  expect(isKnownMissing(client, target, scope)).toBe(false);
  expect(link.getCurrentResult().status).toBe("pending");
  expect(getFileEntry).toHaveBeenCalledTimes(1);
  unmount();
});
