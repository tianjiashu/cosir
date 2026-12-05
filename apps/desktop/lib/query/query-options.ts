/**
 * 查询键与拉取函数在这里成对定义一次（不论有几处调用），调用方 `useQuery(xxxQueryOptions())`，需要选项时展开再加。
 * 这里定义的键只配这里的拉取函数，调用方不再各写一份：同一个键挂两个不同的拉取函数时，
 * 失效刷新会用最后挂上的那个观察者的函数，可能拉错数据或报错。
 * 调用点各自的选项（`enabled`、`staleTime` 等）留在调用点。
 */
import { queryOptions } from "@tanstack/react-query";

import { getAgentConfigurations } from "@/lib/api/configuration";
import { getLocalEntry } from "@/lib/api/local-files";
import { getToolGroups } from "@/lib/api/tool-groups";
import { getDirectory, getFileInfo, type DirectoryPage } from "@/lib/api/workspace-files";
import { HttpError } from "@/lib/http/http-error";
import type { FileScope, FileSource } from "@/lib/files/file-scope";
import { getMCPServers, getSkills } from "@/lib/api/extensions";
import { getModelConnections } from "@/lib/api/model-connections";
import { queryKeys } from "@/lib/query/query-keys";

export const toolGroupsQueryOptions = () => queryOptions({
  queryKey: queryKeys.toolGroups(),
  queryFn: ({ signal }) => getToolGroups({ signal }),
});

/** 某一作用域自己的子 Agent 配置：`null` 为系统级，否则为该工作区的。 */
export const agentConfigurationsQueryOptions = (workspaceId: number | null) => queryOptions({
  queryKey: queryKeys.agents(workspaceId),
  queryFn: ({ signal }) => getAgentConfigurations(workspaceId, { signal }),
});

/**
 * 树根 `root` 下一个目录的内容（文件夹在前，后端已排好），工作区与本机同一份定义。`revision` 是忽略设置的版本：
 * 改了忽略规则即换一份缓存；根参与键，本机标签换根后重新读（目录链接是否成环随根变）。
 * 目录树与阅读栏的路径菜单共用这一份查询与缓存，所以两处看到的是同一份内容、同一套忽略规则。
 *
 * 首次只取第一页；目录树「加载更多」后缓存里条目变多，重新拉取（文件变化触发失效）时按缓存里已有的条数续页，
 * 免得用户展开到一半的长目录被收回第一页。工作区忙（409）与服务端错误重试一次，其余错误直接交给调用方。
 */
export const fileDirectoryQueryOptions = (scope: FileScope, root: string, path: string, revision: string) => queryOptions({
  queryKey: queryKeys.fileDirectory(scope, root, path, revision),
  queryFn: async ({ signal, client, queryKey }) => {
    const loaded = client.getQueryData<DirectoryPage>(queryKey)?.entries.length ?? 0;
    let page = await getDirectory(scope, root, path, undefined, signal);
    while (page.next_cursor && page.entries.length < loaded) {
      const next = await getDirectory(scope, root, path, page.next_cursor, signal);
      page = { ...next, entries: [...page.entries, ...next.entries] };
    }
    return page;
  },
  retry: (count, error) => count < 1 && (!(error instanceof HttpError) || error.status === 409 || error.status >= 500),
  gcTime: 120_000,
});

/** 一个文件的信息（存在性、类型、版本），工作区文件与本机文件同一份查询定义。 */
export const fileInfoQueryOptions = (source: FileSource) => queryOptions({
  queryKey: queryKeys.fileInfo(source.scope, source.path),
  queryFn: ({ signal }) => getFileInfo(source.scope, source.path, signal),
});

/** 本机路径此刻是什么（目录、文件、读不了）：打开前据此决定根与当前文件；不存在（404）不重试，由打开器提示。 */
export const localEntryQueryOptions = (path: string) => queryOptions({
  queryKey: queryKeys.localEntry(path),
  queryFn: ({ signal }) => getLocalEntry(path, signal),
  retry: (count, error) => count < 1 && (!(error instanceof HttpError) || error.status >= 500),
});

/** 某一作用域看得到的 Skill：`null` 为系统级，否则为该工作区的合并视图（含继承的系统级 Skill）。 */
export const skillsQueryOptions = (workspaceId: number | null) => queryOptions({
  queryKey: queryKeys.skills(workspaceId),
  queryFn: ({ signal }) => getSkills(workspaceId, { signal }),
});

/** 某一作用域看得到的 MCP 服务，含义同 {@link skillsQueryOptions}。 */
export const mcpServersQueryOptions = (workspaceId: number | null) => queryOptions({
  queryKey: queryKeys.mcpServers(workspaceId),
  queryFn: ({ signal }) => getMCPServers(workspaceId, { signal }),
});

/**
 * 模型配置文件可以在外部编辑器里手改：只对这一个查询开启窗口聚焦重拉，切回应用即看到改动，且不受缓存新鲜期
 * 限制（`"always"`：改完文件马上切回也要读到）。编辑卡只记用户改过的字段（`useFieldEdits`），没碰过的字段随重拉
 * 更新、保存时不提交，所以重拉不会打断编辑，也不会把外部改动写回去。
 */
export const modelConnectionsQueryOptions = () => queryOptions({
  queryKey: queryKeys.modelConnections(),
  queryFn: ({ signal }) => getModelConnections({ signal }),
  refetchOnWindowFocus: "always",
});
