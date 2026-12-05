import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { readFileStream, type WatchEvent } from "@/lib/api/workspace-files";
import { frontendLog } from "@/lib/logging/frontend-log";
import { useBackendRuntime } from "@/lib/backend/use-backend-runtime";
import { queryKeys } from "@/lib/query/query-keys";
import type { FileScope } from "./file-scope";

/**
 * 一个来源的文件变化订阅：后端按周期比对登记的路径，连上（`ready`）与每次变化（`changed`）都整体重读这个来源的
 * 文件查询；重连同样先重读，不依赖变化的完整重放。端口换代会取消旧请求。
 *
 * 系统级隐藏规则文件也在后端的比对基线里（事件不分是谁变了），所以每次也重读隐藏规则：外部改了规则，目录与搜索随新版本换代。
 */
export function useFileWatch(scope: FileScope, paths: string[]) {
  const client = useQueryClient();
  const backend = useBackendRuntime();
  const pathKey = JSON.stringify([...new Set(paths)].sort());
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    const refresh = () => {
      void client.invalidateQueries({ queryKey: scope.queryKey });
      void client.invalidateQueries({ queryKey: queryKeys.browserVisibility() });
    };
    const connect = async () => {
      try {
        await readFileStream<WatchEvent>(
          scope,
          "watch",
          { paths: JSON.parse(pathKey) },
          controller.signal,
          () => {
            attempts = 0;
            refresh();
          },
        );
        if (!controller.signal.aborted) throw new Error("文件监听连接已断开");
      } catch (error) {
        if (controller.signal.aborted) return;
        void frontendLog(
          "WARNING",
          "file_watch_disconnected",
          "文件监听中断",
          { data: { scope: scope.key }, error },
        );
        timer = setTimeout(
          () => void connect(),
          Math.min(30_000, 1000 * 2 ** attempts++),
        );
      }
    };
    void connect();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [scope, pathKey, client, backend]);
}
