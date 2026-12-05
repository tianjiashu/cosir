import { requestJson } from "@/lib/http/client";
import type { FileEntry } from "@/lib/api/workspace-files";

/** 本机路径此刻是什么：目录、文件或读不了（带原因）；不存在时 404 `FILE_NOT_FOUND`。 */
export const getLocalEntry = (path: string, signal?: AbortSignal) =>
  requestJson<FileEntry>(`/local-files/entry?${new URLSearchParams({ path })}`, { signal });
