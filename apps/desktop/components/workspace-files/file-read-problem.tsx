import { FileXIcon, FolderXIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { EmptyState, ErrorState } from "@/components/ui/state-panel";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";
import { baseName } from "@/lib/files/file-name";
import type { ReadingNavigation } from "./reading-toolbar";

/**
 * 阅读器读不到文件时的统一展示（分类规则见 `lib/workspace-files/read-problem.ts`），工作区文件与本机文件共用。
 *
 * 目标的状态（不存在、工作区不在）用中性空状态：说明发生了什么并给出下一步，不给
 * 「重新读取」——文件恢复时文件监听会让这里自动刷新。只有真正的读取故障才用错误样式与重试。下一步由外层决定能做
 * 什么（`navigation.close` / `searchByName`），这里不判断来源。
 */
export function FileReadProblem({ navigation, error, onRetry }: {
  navigation: ReadingNavigation;
  error: unknown;
  onRetry: () => void;
}) {
  const problem = fileReadProblem(error);
  const { path } = navigation.source;
  const closeButton = <Button size="sm" variant="ghost" onClick={navigation.close}>关闭文件</Button>;
  if (problem === "missing-workspace")
    return (
      <EmptyState className="m-4" icon={<FolderXIcon />} title="工作区已不存在"
        description="工作区目录已被删除或移动，文件浏览器里的内容都无法读取。" />
    );
  if (problem === "missing-file") {
    const { searchByName } = navigation;
    return (
      <EmptyState
        className="m-4"
        icon={<FileXIcon />}
        title="文件不存在"
        description={<><span className="font-mono break-all">{path}</span> 已被删除、移动，或从未存在。文件恢复时这里会自动刷新。</>}
        action={(
          <div className="flex justify-center gap-2">
            <Button size="sm" variant="outline" onClick={() => searchByName(baseName(path))}>查找同名文件</Button>
            {closeButton}
          </div>
        )}
      />
    );
  }
  return <ErrorState className="m-4" message={userErrorMessage(error, "文件读取失败")} onRetry={onRetry} retryLabel="重新读取" />;
}
