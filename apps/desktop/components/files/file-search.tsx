import { IgnoreMenuItem, type FileIgnoring } from "./ignore-menu-item";
import { ObjectMenuItems } from "@/components/object-actions/object-menu-items";
import { fileDragProps } from "@/components/object-actions/use-object-drag";
import { ObjectActions } from "@/lib/object-actions/object-actions";
import { openKeyboardContextMenu } from "@/components/ui/keyboard-context-menu";
import { ContextMenu } from "radix-ui";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { AddReferenceButton } from "@/components/workspace-references/add-reference-button";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { useEffect, useRef, useState, type RefObject } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  parseSearchBatch,
  SearchBatchContractError,
  type SearchBatch,
} from "@/lib/api/workspace-files";
import type { FileScope } from "@/lib/files/file-scope";
import { useStreamedSearch } from "@/lib/files/use-streamed-search";
import { WorkspaceFileIcon } from "@/components/workspace-files/file-icon";
import { Button } from "@/components/ui/button";
import { frontendLog } from "@/lib/logging/frontend-log";
import { currentPlatform } from "@/lib/host-platform/current-platform";
import { MENU_CONTENT_CLASS } from "@/components/ui/menu-tokens";
import { cn } from "@/lib/utils";

/**
 * 文件名搜索的结果列表：搜索时替换目录树（`FileBrowser`），两种来源共用。在树根之下找（本机带树根，见
 * `FileScope.filenameSearchBody`），结果路径是来源自己的写法；点开、多选「添加到对话」、右键菜单（条目操作与忽略）与目录树一致。
 * 隐藏规则换版本时由外层换 key 重新搜，迟到的旧结果归属于旧请求、不会写进来（`useStreamedSearch`）。
 */
export function FileSearch({
  scope,
  root,
  query,
  navigation,
  open,
  clear,
  ignoring,
  searchInput,
}: {
  scope: FileScope;
  /** 浏览器此刻的树根：本机标签只在它之下找。 */
  root: string;
  query: string;
  navigation: boolean;
  open: (path: string) => void;
  clear: () => void;
  ignoring: FileIgnoring;
  /** 搜索框：从结果里忽略成功后焦点回到它（被忽略的那一行已消失）。 */
  searchInput: RefObject<HTMLInputElement | null>;
}) {
  const workspaceId = scope.composerWorkspaceId;
  const { change, pending, onManage } = ignoring;
  const conversation = useAddToConversation();
  const [selected, setSelected] = useState<string[]>([]);
  const anchor = useRef(0);
  const search = useStreamedSearch({
    scope,
    operation: "search",
    request: { body: scope.filenameSearchBody(root, query, false) },
    decode: parseSearchBatch,
    items: (batch: SearchBatch) => batch.entries,
    onError: (error) => {
      if (error instanceof SearchBatchContractError)
        void frontendLog(
          "ERROR",
          "file_search_contract_invalid",
          "文件名搜索响应不符合批次契约",
          { data: { scope: scope.key, invalidFields: error.invalidFields }, error },
        );
    },
  });
  const { items: entries, phase, offset } = search;
  const skipped = search.lastBatch?.skipped ?? 0;
  const reasons = search.lastBatch?.skipped_reasons ?? {};
  const status =
    phase === "complete" ? "搜索完成"
      : phase === "stopped" ? "已停止"
        : phase === "failed" ? userErrorMessage(search.error, "搜索失败")
          : "正在搜索…";
  useEffect(() => setSelected([]), [query, offset]);
  const host = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: entries.length,
    getScrollElement: () => host.current,
    estimateSize: () => 48,
    overscan: 5,
  });
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {navigation && <p className="px-2 pt-2 text-xs text-muted-foreground">选择文件以打开</p>}
      <div className="flex flex-wrap items-center gap-2 p-2 text-xs">
        {selected.length > 0 && (
          <AddReferenceButton
            workspaceId={workspaceId}
            capsules={selected.map((path) => scope.entryCapsule(path, false))}
            label={`添加到对话（${selected.length}）`}
          />
        )}

        <span role="status">
          {status} ·{" "}
          {entries.length
            ? `第 ${offset + 1}–${offset + entries.length} 个文件`
            : "0 个文件"}
          {skipped > 0 ? ` · ${skipped} 个条目未扫描，结果可能不完整` : ""}
        </span>
        {phase === "running" && (
          <Button
            size="sm"
            variant="ghost"
            onClick={search.stop}
          >
            停止
          </Button>
        )}
        {(phase === "stopped" || phase === "failed") && (
          <Button
            size="sm"
            variant="ghost"
            onClick={search.retry}
          >
            重新搜索
          </Button>
        )}
        {phase === "complete" && (search.hasPrevious || search.hasNext) && (
          <>
            <Button
              size="sm"
              variant="ghost"
              disabled={!search.hasPrevious}
              onClick={search.previousPage}
            >
              上一页
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={!search.hasNext}
              onClick={search.nextPage}
            >
              下一页
            </Button>
          </>
        )}
      </div>
      {skipped > 0 && (
        <details className="px-2 pb-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">查看未扫描原因</summary>
          <ul className="space-y-1 py-2">
            {Object.entries(reasons).map(([reason, count]) => (
              <li key={reason}>
                {reason}：{count} 项
              </li>
            ))}
          </ul>
          <p>
            检查目录权限或链接目标后，可在搜索框按 Enter 重新搜索。
          </p>
          <Button
            size="sm"
            variant="ghost"
            disabled={phase === "running"}
            onClick={search.retry}
          >
            重新搜索
          </Button>
        </details>
      )}
      {phase === "complete" && entries.length === 0 && (
        <div className="space-y-2 p-4 text-sm">
          <p>没有匹配的文件</p>
          <p className="text-xs text-muted-foreground">
            尝试更短的文件名或路径，或使用 glob 模式。
          </p>
          <Button size="sm" variant="outline" onClick={clear}>
            清空搜索，返回目录
          </Button>
          <Button size="sm" variant="ghost" onClick={onManage}>
            管理忽略项
          </Button>
        </div>
      )}
      <div ref={host} className="min-h-0 flex-1 overflow-auto">
        <div
          style={{ height: virtualizer.getTotalSize(), position: "relative" }}
        >
          {virtualizer.getVirtualItems().map((item) => {
            const entry = entries[item.index];
            return (
              <ContextMenu.Root key={entry.path}>
                <ContextMenu.Trigger asChild>
                  <button
                    className={`absolute left-0 flex w-full items-center gap-2 px-3 text-left text-xs hover:bg-muted ${selected.includes(entry.path) ? "bg-primary/10" : ""}`}
                    style={{ top: item.start, height: item.size }}
                    aria-pressed={selected.includes(entry.path)}
                    onKeyDown={(event) => openKeyboardContextMenu(event)}
                    // 拖到访达或其他应用得到文件本身；选中多项时拖整组。
                    {...fileDragProps(() => (selected.includes(entry.path) ? selected : [entry.path]).map((path) => scope.absolutePath(path)))}
                    onClick={(event) => {
                      if (event.shiftKey)
                        setSelected(
                          entries
                            .slice(
                              Math.min(anchor.current, item.index),
                              Math.max(anchor.current, item.index) + 1,
                            )
                            .map((entry) => entry.path),
                        );
                      else if (currentPlatform().primaryModifierHeld(event)) {
                        anchor.current = item.index;
                        setSelected((current) =>
                          current.includes(entry.path)
                            ? current.filter((path) => path !== entry.path)
                            : [...current, entry.path],
                        );
                      } else {
                        anchor.current = item.index;
                        open(entry.path);
                      }
                    }}
                    onContextMenu={() => {
                      anchor.current = item.index;
                      setSelected((current) =>
                        current.includes(entry.path) ? current : [entry.path],
                      );
                    }}
                    title={scope.displayPath(entry.path)}
                  >
                    <WorkspaceFileIcon name={entry.name} />
                    <span className="min-w-0">
                      <span className="block truncate text-sm">
                        {entry.name}
                      </span>
                      <span className="block truncate text-muted-foreground">
                        {scope.displayPath(entry.path)}
                      </span>
                    </span>
                  </button>
                </ContextMenu.Trigger>
                <ContextMenu.Portal>
                  <ContextMenu.Content className={cn(MENU_CONTENT_CLASS, "min-w-40")}>
                    {/* 搜索只出文件；选中多项时「添加到对话」「复制文件本身」一次作用于整组。 */}
                    <ObjectMenuItems
                      parts={ContextMenu}
                      actions={ObjectActions.forFileEntry(scope, { path: entry.path, directory: false }, {
                        conversation,
                        source: "file_search",
                        selection: selected.includes(entry.path)
                          ? selected.map((path) => ({ path, directory: false }))
                          : undefined,
                      })}
                    />
                    <IgnoreMenuItem
                      paths={
                        selected.includes(entry.path) ? selected : [entry.path]
                      }
                      pending={pending}
                      onIgnore={(paths) => {
                        void change(paths, true).then((ok) => {
                          if (ok) searchInput.current?.focus();
                        });
                      }}
                    />
                  </ContextMenu.Content>
                </ContextMenu.Portal>
              </ContextMenu.Root>
            );
          })}
        </div>
      </div>
    </div>
  );
}
