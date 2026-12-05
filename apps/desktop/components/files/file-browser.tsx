import { FolderTreeIcon } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { PanelResizeHandle } from "@/components/ui/panel-resize-handle";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { FilePreview } from "@/components/workspace-files/file-preview";
import { ReadingCommandsScope } from "@/components/workspace-files/reading-commands-scope";
import { useElementSize } from "@/hooks/use-element-size";
import { useDockContentVisible } from "@/lib/dock/dock-content-visibility";
import { fileBrowser, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { ancestorsWithin } from "@/lib/files/file-tree-paths";
import type { FileScope } from "@/lib/files/file-scope";
import { useBrowserVisibility, useChangeBrowserVisibility } from "@/lib/files/file-visibility";
import { useWatchedPaths } from "@/lib/files/file-watch-store";
import type { LineRange } from "@/lib/links/resolve-link";
import { cn } from "@/lib/utils";
import { FileNameSearchBar } from "./file-name-search-bar";
import { FilePathBreadcrumb } from "./file-path-breadcrumb";
import { FileSearch } from "./file-search";
import { FileTree } from "./file-tree";
import type { FileIgnoring } from "./ignore-menu-item";
import { IgnoredItemsDialog } from "./ignored-items-dialog";

/**
 * 右侧面板里的文件浏览器：左边目录树、右边阅读，工作区「文件」标签与本机标签都是它，只交出内容，外框、铺满与
 * 收起归停靠区。文件名搜索（搜索时替换目录树）与忽略（右键忽略、管理忽略项）两种来源都有、都在这一层；来源的差异
 * 只在 `FileScope`，外层只给来源、浏览器键（状态在 `file-browser-store`）、目录栏第一行里来源自己的控件，以及怎么
 * 打开搜索结果。隐藏规则是系统级一份（`lib/files/file-visibility`），它的版本让目录缓存与搜索换代。
 *
 * 一次只看一个文件（`current`，换文件即替换；停靠区的标签显示它的名字）。左右两栏第一行对齐：目录栏放搜索行
 * （`FileNameSearchBar`），阅读栏放各预览器的工具栏（目录开关 · 可点的路径 · 预览器操作）。够宽（≥650px）时目录与阅读并排，否则
 * 二者轮流占满，目录开关在两者间切换。
 *
 * 停靠区让它常驻挂载、看不见时 `hidden`：此时不登记文件监听（`useDockContentVisible`），读尺寸与滚动的地方各自做
 * DOM 自检，保住树的展开与滚动、阅读位置和 PDF 页。
 */
export function FileBrowser({ scope, browserKey, rootName, testId, tree, rootControls, openSearchResult }: {
  scope: FileScope;
  browserKey: string;
  rootName: string;
  testId: string;
  tree: { label: string; testId: string };
  /** 目录栏第一行里来源自己的控件（搜索框之后、「更多」菜单之前）。 */
  rootControls?: ReactNode;
  /**
   * 打开一个搜索结果（带「查找文件」入口给的行范围）；缺省在这个浏览器里直接换成看它。工作区经打开器走
   * （先确认存在、定位行）。
   */
  openSearchResult?: (path: string, lines: LineRange | undefined) => void;
}) {
  const visible = useDockContentVisible();
  const files = useFileBrowserStore((s) => fileBrowser(s.byKey, browserKey));
  const patch = useFileBrowserStore((s) => s.patch);
  const visibility = useBrowserVisibility(visible);
  const { change, pending } = useChangeBrowserVisibility();
  const [manageIgnored, setManageIgnored] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const revision = visibility.data?.revision ?? "loading";
  // 忽略对来源路径发起，换成绝对路径写进系统级规则只在这里。
  const ignoring: FileIgnoring = {
    pending,
    change: (paths, ignored) => change(paths.map((path) => scope.visibilityPath(path)), ignored),
    onManage: () => setManageIgnored(true),
  };
  const searchByName = (name: string) => useFileBrowserStore.getState().searchFilename(browserKey, name);
  const clearSearch = () => patch(browserKey, { searchText: "", searchRequest: null });
  const { searchRequest } = files;
  const query = files.searchText.trim();
  const [reveal, setReveal] = useState(0);
  const [shell, { width: availableWidth }] = useElementSize<HTMLDivElement>();
  const wide = availableWidth >= 650;
  const treeMaxWidth = Math.max(160, Math.min(420, availableWidth - 324));
  const treeWidth = Math.min(files.treeWidth, treeMaxWidth);
  const root = useRef<HTMLDivElement>(null);
  const treeColumn = useRef<HTMLDivElement>(null);

  const treeVisible = wide ? files.treeVisible : files.browsing || !files.current;
  const readingVisible = wide || !treeVisible;
  useWatchedPaths(visible ? scope : null, files.current ? [...files.expanded, files.current] : files.expanded);
  const revealPath = () => {
    if (!files.current) return;
    patch(browserKey, {
      expanded: [...new Set([...files.expanded, ...ancestorsWithin(files.root, files.current)])],
      treeVisible: true,
      browsing: true,
      searchText: "",
      searchRequest: null,
    });
    setReveal((v) => v + 1);
  };
  const toggleTree = () => patch(browserKey, wide ? { treeVisible: !treeVisible } : { browsing: !treeVisible });
  const previousReadingVisible = useRef(readingVisible);
  // 只在切回目录时转移焦点；初次挂载目录不能抢走对话输入框的焦点。
  useLayoutEffect(() => {
    const wasReading = previousReadingVisible.current;
    previousReadingVisible.current = readingVisible;
    if (wide || wasReading === readingVisible) return;
    if (readingVisible)
      root.current?.querySelector<HTMLButtonElement>('[data-slot="file-path-current"]')?.focus();
    else if (wasReading)
      (treeColumn.current?.querySelector<HTMLElement>("input") ?? treeColumn.current?.querySelector<HTMLElement>('[role="tree"]'))?.focus();
  }, [wide, readingVisible]);
  const treeToggle = (
    <TooltipIconButton
      tooltip={treeVisible ? "收起目录" : "浏览目录与搜索"}
      aria-label="切换目录面板"
      aria-pressed={treeVisible}
      className={cn("size-7 shrink-0", treeVisible && "bg-muted text-foreground")}
      onClick={toggleTree}
    >
      <FolderTreeIcon />
    </TooltipIconButton>
  );
  return (
    <>
    {/* 对话框挂在阅读命令范围之外：门户里的按键仍沿 React 树冒泡，放在里面会被阅读快捷键接走。 */}
    <IgnoredItemsDialog scope={scope} root={files.root} open={manageIgnored} onOpenChange={setManageIgnored} />
    <ReadingCommandsScope ref={root} testId={testId}>
      <div ref={shell} className="flex min-h-0 flex-1 overflow-hidden">
        {treeVisible && (
          <div ref={treeColumn} className="flex min-h-0 min-w-0 flex-col" style={{ width: wide ? treeWidth : "100%", flexShrink: 0 }}>
            <FileNameSearchBar
              browserKey={browserKey}
              // 窄面板浏览目录时阅读栏不在，目录开关挪进这一行，点它回到正在看的文件。
              toggle={!readingVisible && files.current ? treeToggle : null}
              controls={rootControls}
              inputRef={searchInput}
              onManageIgnored={ignoring.onManage}
            />
            {query && searchRequest ? (
              <FileSearch
                key={`${searchRequest.id}:${revision}`}
                scope={scope}
                root={files.root}
                query={searchRequest.query}
                navigation={searchRequest.navigation !== undefined}
                open={(path) => {
                  patch(browserKey, { searchRequest: { ...searchRequest, navigation: undefined } });
                  if (openSearchResult) openSearchResult(path, searchRequest.navigation?.lines);
                  else useFileBrowserStore.getState().open(browserKey, path);
                }}
                clear={clearSearch}
                ignoring={ignoring}
                searchInput={searchInput}
              />
            ) : query ? (
              <div className="p-4 text-sm text-muted-foreground" role="status">
                按 Enter 开始查找。
              </div>
            ) : (
              <FileTree
                scope={scope}
                browserKey={browserKey}
                rootName={rootName}
                reveal={reveal}
                revision={revision}
                label={tree.label}
                testId={tree.testId}
                ignoring={ignoring}
              />
            )}
          </div>
        )}
        {wide && treeVisible && (
          <PanelResizeHandle
            label="调整文件目录宽度"
            value={treeWidth}
            min={160}
            max={treeMaxWidth}
            onChange={(width) => patch(browserKey, { treeWidth: width })}
          />
        )}
        <div className={readingVisible ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
          {files.current ? (
            <FilePreview
              key={files.current}
              navigation={{
                source: scope.source(files.current),
                pathBar: <>{treeToggle}<FilePathBreadcrumb navigation={{ scope, browserKey, root: files.root, path: files.current, revision, revealPath }} /></>,
                close: () => useFileBrowserStore.getState().clear(browserKey),
                searchByName,
              }}
            />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
              选择文件以查看内容
              <Button size="sm" variant="ghost" onClick={() => patch(browserKey, { treeVisible: true, browsing: true })}>浏览文件</Button>
            </div>
          )}
        </div>
      </div>
    </ReadingCommandsScope>
    </>
  );
}
