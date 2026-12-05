import { jsonRequestInit, requestJson } from "@/lib/http/client";

/**
 * 文件浏览器的隐藏规则：系统级一份，按绝对路径（`LocalPath.text` 写法）记，与来源无关——工作区「文件」与本机
 * 文件夹标签读的是同一份。目录列表与文件名搜索由后端按它过滤；`revision` 变了，目录缓存与搜索随之换代。
 */
export type BrowserVisibility = { ignored_paths: string[]; revision: string };
export type VisibilityChange = {
  settings: BrowserVisibility;
  /** 这次实际改变的绝对路径（已在或已不在规则里的不算），撤销按它回滚。 */
  changed_paths: string[];
};

export const getBrowserVisibility = (signal?: AbortSignal) =>
  requestJson<BrowserVisibility>("/file-browser/visibility", { signal });

/** `paths` 是绝对路径（来源路径经 `FileScope.visibilityPath` 换算）。 */
export const changeBrowserVisibility = (paths: string[], ignored: boolean) =>
  requestJson<VisibilityChange>("/file-browser/visibility", jsonRequestInit({ paths, ignored }, { method: "PATCH" }));
