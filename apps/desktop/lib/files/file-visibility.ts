import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { changeBrowserVisibility, getBrowserVisibility } from "@/lib/api/file-browser";
import { baseName } from "@/lib/files/file-name";
import { frontendLog } from "@/lib/logging/frontend-log";
import { queryKeys } from "@/lib/query/query-keys";
import { notify } from "@/lib/notify";

/**
 * 文件浏览器的隐藏规则（系统级一份、按绝对路径，见 `lib/api/file-browser`）。查询缓存只承载后端配置；版本变化让
 * 目录分页与搜索重新读取，阅读标签不参与。外部改了规则文件时，文件监听的 `changed` 也会让它重读（`useFileWatch`）。
 */
export function useBrowserVisibility(enabled = true) {
  return useQuery({
    queryKey: queryKeys.browserVisibility(),
    queryFn: ({ signal }) => getBrowserVisibility(signal),
    enabled,
    staleTime: 15_000,
    // @ 候选也可能独立于文件浏览器使用；此时仍能收敛外部配置修改。
    refetchInterval: enabled ? 15_000 : false,
  });
}

/**
 * 改隐藏规则：`change` 收绝对路径（来源路径先经 `FileScope.visibilityPath` 换算），成功后提示并给撤销，失败提示并给重试；
 * 返回是否成功（调用方据此决定焦点）。同一份规则的修改串行（mutation scope）。
 */
export function useChangeBrowserVisibility() {
  const client = useQueryClient();
  const key = queryKeys.browserVisibility();
  const pending = useIsMutating({ mutationKey: key }) > 0;
  const mutation = useMutation({
    mutationKey: key,
    scope: { id: "browser-visibility" },
    mutationFn: ({ paths, ignored }: { paths: string[]; ignored: boolean }) => changeBrowserVisibility(paths, ignored),
    onSuccess: async (result) => {
      await client.cancelQueries({ queryKey: key });
      client.setQueryData(key, result.settings);
    },
  });
  const change = async (paths: string[], ignored: boolean): Promise<boolean> => {
    try {
      const result = await mutation.mutateAsync({ paths, ignored });
      if (result.changed_paths.length) {
        notify.success(
          ignored
            ? `已忽略 ${paths.length === 1 ? baseName(paths[0]) : `${result.changed_paths.length} 项`}`
            : "已恢复显示",
          {
            description: ignored ? "仅影响文件浏览器和界面搜索" : undefined,
            action: ignored ? { label: "撤销", onClick: () => void change(result.changed_paths, false) } : undefined,
          },
        );
      }
      return true;
    } catch (error) {
      void frontendLog("ERROR", "file_browser_visibility_failed", "更新文件浏览器忽略设置失败", {
        data: { paths, ignored },
        error,
      });
      notify.error(ignored ? "忽略失败" : "恢复显示失败", {
        error,
        action: { label: "重试", onClick: () => void change(paths, ignored) },
      });
      return false;
    }
  };
  return { change, pending };
}
