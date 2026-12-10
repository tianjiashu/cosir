import { ChevronRightIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { Fragment } from "react";
import { useQuery } from "@tanstack/react-query";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { MENU_SEPARATOR_CLASS, ObjectMenuItems } from "@/components/object-actions/object-menu-items";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import { ObjectActions } from "@/lib/object-actions/object-actions";
import { fileDirectoryQueryOptions } from "@/lib/query/query-options";
import { cn } from "@/lib/utils";
import { useFileBrowserStore } from "@/lib/files/file-browser-store";
import { ancestorsWithin } from "@/lib/files/file-tree-paths";
import type { FileScope } from "@/lib/files/file-scope";
import { WorkspaceFileIcon } from "@/components/workspace-files/file-icon";

const SEGMENT_CLASS = "text-muted-foreground hover:text-foreground hover:bg-(--icon-button-hover) data-[state=open]:bg-(--icon-button-hover) data-[state=open]:text-foreground focus-visible:outline-ring truncate rounded px-1 py-1 text-sm focus-visible:outline-2";
const DIRECTORY_MENU_CLASS = cn(MENU_CONTENT_CLASS, "max-h-(--radix-dropdown-menu-content-available-height) max-w-80 min-w-48 overflow-y-auto");
const DIRECTORY_ITEM_CLASS = cn(MENU_ITEM_CLASS, "flex items-center gap-2 data-[state=open]:bg-muted");

/**
 * 阅读栏的文件路径：根下每一段目录都能点开，列出这个目录里的内容（文件夹带子菜单、按需读取），点文件就换成看它；
 * 最后一段是文件名，点开是这个文件的对象菜单（与目录树右键同一份）加「在目录中定位当前文件」。路径从根下第一层开始，不写根（目录树的根节点已经写了）。
 *
 * 目录内容与目录树读的是同一份查询（`fileDirectoryQueryOptions`），忽略规则、文件变化后的刷新两处一致。
 * 放不下时目录段先收窄（悬停看全名），文件名最后收窄。
 */
/** 路径导航需要的浏览器事实：来源、浏览器键与根、当前文件、目录缓存的版本，以及「在目录中定位」。 */
type BreadcrumbTarget = { scope: FileScope; browserKey: string; root: string; path: string; revision: string; revealPath: () => void };

export function FilePathBreadcrumb({ navigation }: { navigation: BreadcrumbTarget }) {
  const directories = ancestorsWithin(navigation.root, navigation.path).slice(1);
  return (
    <nav aria-label="文件路径" className="flex min-w-0 flex-1 items-center">
      {directories.map((directory) => (
        <Fragment key={directory}>
          <DirectorySegment navigation={navigation} name={lastSegment(directory)} path={directory} />
          <PathSeparator />
        </Fragment>
      ))}
      <FileNameSegment navigation={navigation} name={lastSegment(navigation.path)} />
    </nav>
  );
}

function PathSeparator() {
  return <span aria-hidden="true" className="text-muted-foreground/60 shrink-0 px-0.5 text-sm">/</span>;
}

const lastSegment = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** 一段目录：点开列出它的内容。 */
function DirectorySegment({ navigation, name, path }: { navigation: BreadcrumbTarget; name: string; path: string }) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger className={cn(SEGMENT_CLASS, "max-w-40 min-w-6 shrink")} title={path} aria-label={`目录 ${path}`}>
        {name}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" sideOffset={4} className={DIRECTORY_MENU_CLASS}>
          <DirectoryEntries navigation={navigation} path={path} />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** 一个目录的内容：菜单打开时才挂载、才读取；文件夹再嵌一层子菜单，同样打开时才读。 */
function DirectoryEntries({ navigation, path }: { navigation: BreadcrumbTarget; path: string }) {
  const { scope, browserKey, root, revision } = navigation;
  const query = useQuery(fileDirectoryQueryOptions(scope, root, path, revision));
  if (query.isPending) return <DropdownMenu.Item disabled className={cn(MENU_ITEM_CLASS, "text-muted-foreground")}>正在读取…</DropdownMenu.Item>;
  if (query.isError) return <DropdownMenu.Item disabled className={cn(MENU_ITEM_CLASS, "text-muted-foreground")}>读取失败</DropdownMenu.Item>;
  const page = query.data;
  return (
    <>
      {page.entries.length === 0 && <DropdownMenu.Item disabled className={cn(MENU_ITEM_CLASS, "text-muted-foreground")}>空目录</DropdownMenu.Item>}
      {page.entries.map((entry) => entry.kind === "directory" ? (
        <DropdownMenu.Sub key={entry.path}>
          <DropdownMenu.SubTrigger className={DIRECTORY_ITEM_CLASS}>
            <WorkspaceFileIcon name={entry.name} folder />
            <span className="min-w-0 flex-1 truncate">{entry.name}</span>
            <ChevronRightIcon aria-hidden="true" className="text-muted-foreground size-3.5 shrink-0" />
          </DropdownMenu.SubTrigger>
          <DropdownMenu.Portal>
            <DropdownMenu.SubContent sideOffset={4} className={DIRECTORY_MENU_CLASS}>
              <DirectoryEntries navigation={navigation} path={entry.path} />
            </DropdownMenu.SubContent>
          </DropdownMenu.Portal>
        </DropdownMenu.Sub>
      ) : (
        <DropdownMenu.Item key={entry.path} disabled={entry.kind !== "file"} title={entry.hint ?? undefined}
          className={cn(DIRECTORY_ITEM_CLASS, entry.path === navigation.path && "font-medium")}
          onSelect={() => useFileBrowserStore.getState().open(browserKey, entry.path)}>
          <WorkspaceFileIcon name={entry.name} />
          <span className="min-w-0 flex-1 truncate">{entry.name}</span>
        </DropdownMenu.Item>
      ))}
      {/* 菜单只放第一页；更长的目录交给能分页的目录树。 */}
      {page.next_cursor && (
        <>
          <DropdownMenu.Separator className="bg-border my-1 h-px" />
          <DropdownMenu.Item className={cn(MENU_ITEM_CLASS, "text-muted-foreground")}
            onSelect={() => useFileBrowserStore.getState().revealDirectory(browserKey, path)}>
            在目录中查看全部（{page.total}）
          </DropdownMenu.Item>
        </>
      )}
    </>
  );
}

/**
 * 文件名：点开是当前文件的对象菜单（添加到对话、复制 ▸、另存为、打开方式 ▸、在 X 中显示，见 `ObjectActions`），
 * 最后是「在目录中定位当前文件」。已经身在文件浏览器里，不给「在文件浏览器中打开」。完整路径在悬停提示里。
 */
function FileNameSegment({ navigation, name }: { navigation: BreadcrumbTarget; name: string }) {
  return (
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger data-slot="file-path-current" className={cn(SEGMENT_CLASS, "text-foreground min-w-0 shrink-[0.2] text-left")}
        title={navigation.path} aria-label={`文件路径 ${navigation.path}`}>
        {name}
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" sideOffset={4} className={cn(MENU_CONTENT_CLASS, "min-w-48 max-w-80")}>
          <CurrentFileItems navigation={navigation} />
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** 菜单打开时才挂载、才算对象动作。 */
function CurrentFileItems({ navigation }: { navigation: BreadcrumbTarget }) {
  const conversation = useAddToConversation();
  const actions = ObjectActions.forFileEntry(navigation.scope, { path: navigation.path, directory: false }, { conversation, source: "reading_toolbar" });
  return (
    <>
      <ObjectMenuItems actions={actions} parts={DropdownMenu} />
      <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
      <DropdownMenu.Item className={MENU_ITEM_CLASS} onSelect={navigation.revealPath}>在目录中定位当前文件</DropdownMenu.Item>
    </>
  );
}
