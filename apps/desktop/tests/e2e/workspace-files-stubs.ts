import { readFileSync } from "node:fs";

import type { Page, Route } from "@playwright/test";

/** 桩里一个文件的现状：`missing` 表示已不存在（404），`denied` 表示无法访问（403）。 */
export type StubFile =
  | { size: number; kind?: "text" | "markdown" | "image" | "svg"; width?: number; height?: number; version?: string }
  | "missing"
  | "denied";

/**
 * 非集成 E2E 的文件接口桩：内存测试服务没有文件浏览器接口，而快照里有交付的文件时，卡片会现读 `info`、
 * 会话会订阅 `watch`。工作区（`/workspaces/:id/files/`）与本机（`/local-files/`）两个来源共用一张表：工作区文件按相对路径、
 * 工作区外的文件按绝对路径登记。这里按表回答点击验证（`entry`）与文件信息；监听请求挂起不回，等同一条一直开着的连接，不会断线重连、
 * 刷告警。`directories` 给出工作区目录树（目录 → 子目录名）。图片资源回一张 1×1 PNG。其余操作照常交给测试服务。需要真实读写与监听事件的用例用 `WorkspaceFilesBackend`。
 */
export async function stubWorkspaceFiles(
  page: Page,
  { files = {}, directories = {}, images = {} }: {
    files?: Record<string, StubFile>;
    directories?: Record<string, string[]>;
    /** 图片资源：工作区相对路径或本机绝对路径 → 本机样本文件。没给的图片回一张 1×1 PNG。 */
    images?: Record<string, string>;
  } = {},
) {
  const pending: Route[] = [];
  // 中止的监听请求（换登记集合、StrictMode 重跑 effect）不再算作连接。
  page.on("requestfailed", (request) => {
    const index = pending.findIndex((route) => route.request() === request);
    if (index >= 0) pending.splice(index, 1);
  });
  const answer = async (route: Route, local: boolean) => {
    const url = new URL(route.request().url());
    const operation = url.pathname.split("/").at(-1);
    const path = url.searchParams.get("path") ?? "";
    if (operation === "watch") {
      pending.push(route);
      return;
    }
    if (operation === "directory" && !local) {
      const children = directories[path] ?? [];
      const entries = children.map((name) => ({ path: path ? `${path}/${name}` : name, name, kind: "directory", symlink: false, hint: null }));
      return route.fulfill({ json: { path, entries, next_cursor: null, total: entries.length } });
    }
    const file = files[path];
    if (operation === "entry") {
      const folder = path in directories || Object.entries(directories).some(([parent, children]) => children.some((name) => (parent ? `${parent}/${name}` : name) === path));
      if (!folder && (file === undefined || file === "missing")) return route.fulfill({ status: 404, json: { detail: { code: "FILE_NOT_FOUND", message: "文件不存在" } } });
      return route.fulfill({ json: { path, name: path.split("/").at(-1), kind: folder ? "directory" : "file", symlink: false, hint: null } });
    }
    if (operation === "info") {
      if (file === undefined || file === "missing") return route.fulfill({ status: 404, json: { detail: { code: "FILE_NOT_FOUND", message: "文件不存在" } } });
      if (file === "denied") return route.fulfill({ status: 403, json: { detail: { code: "FILE_ACCESS_DENIED", message: "无法访问文件：系统拒绝读取" } } });
      const kind = file.kind ?? "text";
      return route.fulfill({
        json: {
          path, name: path.split("/").at(-1), root_path: local ? "/" : "/demo", size: file.size, modified_ns: 1,
          version: file.version ?? "v1", kind, mime: kind === "image" ? "image/png" : "text/plain",
          width: file.width ?? null, height: file.height ?? null,
        },
      });
    }
    if (operation === "resource") {
      const body = images[path] ? readFileSync(images[path]) : Buffer.from(ONE_PIXEL_PNG, "base64");
      return route.fulfill({ body, contentType: "image/png" });
    }
    if (operation === "text") return route.fulfill({ json: { text: "# 报告", offset: 0, next_offset: null, size: 8 } });
    return route.fallback();
  };
  await page.route(/\/workspaces\/\d+\/files\//, (route) => answer(route, false));
  await page.route(/\/local-files\//, (route) => answer(route, true));
  return {
    /** 当前仍开着的监听请求数（每个来源一条）。 */
    watchCount: () => pending.length,
  };
}

const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
