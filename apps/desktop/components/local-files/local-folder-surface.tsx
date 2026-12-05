import { ChevronDownIcon, FolderIcon, FolderUpIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";

import { FileBrowser } from "@/components/files/file-browser";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { fileExit } from "@/lib/desktop-host/file-exits";
import { fileBrowser, localBrowserKey, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { LocalFileScope } from "@/lib/files/file-scope";
import { ancestorsWithin } from "@/lib/files/file-tree-paths";
import { LocalPath } from "@/lib/files/local-path";
import { cn } from "@/lib/utils";

/**
 * 右侧面板的本机文件夹标签：与「文件」同一个文件浏览器（`FileBrowser`），来源是本机、根是这个文件夹；文件名搜索
 * （只在树根之下找）与忽略同「文件」。本机才有的只在目录栏第一行搜索框之后：「上级文件夹」（选一个把根换过去）与
 * 「在文件夹中显示」。根的名字只由目录树的根节点写一次。
 *
 * 默认导出供停靠区 `lazy` 按需加载（与工作区文件浏览器同样较重）。
 */
export default function LocalFolderSurface({ tabId }: { tabId: string }) {
  const browserKey = localBrowserKey(tabId);
  // 本机浏览器在标签开出时带根建好（`useOpenLocalPath`），标签还在停靠区里就一直在（`file-browser-store` 的对账）。
  const location = LocalPath.of(useFileBrowserStore((s) => fileBrowser(s.byKey, browserKey).root));
  return (
    <FileBrowser
      scope={LocalFileScope.instance}
      browserKey={browserKey}
      rootName={location.name}
      testId="local-folder-surface"
      tree={{ label: "本机文件目录", testId: "local-file-tree" }}
      rootControls={<LocalRootControls browserKey={browserKey} location={location} />}
    />
  );
}

/**
 * 搜索框之后的本机控件：「上级文件夹」列出根的全部上级（选一个把根换过去；根已是文件系统根时不可用）与「在文件夹中显示」。
 * 与搜索框同在一行，所以只放图标（悬停提示与读屏名称照旧）。
 */
function LocalRootControls({ browserKey, location }: { browserKey: string; location: LocalPath }) {
  const above = location.isFilesystemRoot ? [] : ancestorsWithin(location.filesystemRoot.text, location.text).reverse();
  const reveal = fileExit("reveal");
  return (
    <>
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger disabled={above.length === 0} aria-label="在上级文件夹中浏览" title="上级文件夹"
          className="text-muted-foreground hover:text-foreground hover:bg-(--icon-button-hover) data-[state=open]:bg-(--icon-button-hover) data-[state=open]:text-foreground focus-visible:outline-ring flex h-7 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-sm focus-visible:outline-2 disabled:pointer-events-none disabled:opacity-50">
          <FolderUpIcon aria-hidden="true" className="size-4 shrink-0" />
          <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content align="start" sideOffset={4} className={cn(MENU_CONTENT_CLASS, "max-w-80 min-w-48")}>
            {above.map((path) => (
              <DropdownMenu.Item key={path} title={path} className={cn(MENU_ITEM_CLASS, "flex items-center gap-2")}
                onSelect={() => useFileBrowserStore.getState().reroot(browserKey, path)}>
                <FolderIcon aria-hidden="true" className="text-muted-foreground size-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate">{LocalPath.of(path).name}</span>
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {reveal && (
        <TooltipIconButton type="button" tooltip={reveal.label} aria-label={reveal.label} className="size-7 shrink-0" onClick={() => reveal.run(location.native)}>
          <FolderIcon />
        </TooltipIconButton>
      )}
    </>
  );
}
