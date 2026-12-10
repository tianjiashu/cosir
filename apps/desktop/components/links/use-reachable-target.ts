import { useQueries, type UseQueryOptions } from "@tanstack/react-query";

import type { LinkOpener } from "@/components/links/use-open-link";
import { presenceKeys, provesMissing } from "@/lib/links/known-missing-target";
import type { LinkTarget } from "@/lib/links/resolve-link";

/**
 * 把打开器解析出的目标过一遍「已确认不存在」（规则见 `known-missing-target`）：不存在时返回 null，调用方按
 * 「解析不出目标」渲染纯文本（或禁用入口），各界面原有的那个分支即是降级去处。`scope` 取解析它的打开器的
 * `fileScope`：存在性按打开器的工作区记，按别的根解析的路径（Skill 自己的文件）不会对上工作区的同名路径。
 *
 * 以停用的查询观察者挂在存在性查询上：只读不发请求（不替用户预检，工作区文件变化时也不重读），同时让
 * 「不存在」在链接显示期间不被缓存回收；打开入口的 `fetchQuery` 本身不留观察者，没有这一层几分钟后链接会原地复活。
 * 链接离开屏幕超过缓存回收时间再回来时恢复可点，再点一次会重新确认。
 */
export function useReachableTarget<T extends LinkTarget>(target: T | null, scope: LinkOpener["fileScope"]): T | null {
  return useKnownMissing(target, scope) ? null : target;
}

/**
 * 目标是否已确认不存在（规则见 `known-missing-target`）。以停用的观察者挂在存在性查询上：只读不发请求，同时让
 * 「不存在」在显示期间不被缓存回收。交付物现读也经它合入链接留下的事实，两处对同一个文件说法一致。
 */
export function useKnownMissing(target: LinkTarget | null, scope: LinkOpener["fileScope"]): boolean {
  const keys = target === null ? [] : presenceKeys(target, scope);
  // 停用的观察者不需要 queryFn：它从不发请求，缓存里那条查询的 queryFn 由读取它的入口带入。
  const queries: UseQueryOptions[] = keys.map((queryKey) => ({ queryKey, enabled: false }));
  return provesMissing(useQueries({ queries }));
}
