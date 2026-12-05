import { FileBrowser } from "@/components/files/file-browser";
import { useOpenWorkspacePath } from "@/components/workspace-references/use-open-workspace-path";
import type { Workspace } from "@/lib/api/workspaces";
import { workspaceBrowserKey } from "@/lib/files/file-browser-store";
import { WorkspaceFileScope } from "@/lib/files/file-scope";

/**
 * 右侧面板的「文件」：当前工作区的文件浏览器（`FileBrowser`，根是工作区；文件名搜索与忽略两种来源共用，都在那一层）。
 * 工作区才有的只有搜索结果怎么打开：经工作区打开器（先确认存在、按「查找文件」给的行范围定位）。浏览状态按工作区
 * 存在 `file-browser-store`，同一工作区的会话共用一份。
 *
 * 默认导出供停靠区 `lazy` 按需加载（目录、阅读器、PDF.js 等较重的依赖不进首屏包）。
 */
export default function WorkspaceFilesSurface({ workspace }: { workspace: Workspace }) {
  const { workspace_id: workspaceId, root_path: rootPath, name: workspaceName } = workspace;
  const opener = useOpenWorkspacePath();
  return (
    <FileBrowser
      scope={WorkspaceFileScope.of(workspaceId, rootPath)}
      browserKey={workspaceBrowserKey(workspaceId)}
      rootName={workspaceName}
      testId="workspace-files-surface"
      tree={{ label: "工作区文件目录", testId: "workspace-file-tree" }}
      openSearchResult={(path, lines) => void opener?.openFile(path, { lines })}
    />
  );
}
