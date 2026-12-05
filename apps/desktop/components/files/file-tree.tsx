import { useElementSize } from "@/hooks/use-element-size";
import { copyText } from "@/lib/clipboard";
import { IgnoreMenuItem, type FileIgnoring } from "./ignore-menu-item";
import { isContextMenuKey, openContextMenuAt } from "@/components/ui/keyboard-context-menu";
import { useReferenceBridge } from "@/components/workspace-references/reference-bridge";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useCallback,
} from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { Tree, type TreeApi, type NodeRendererProps } from "react-arborist";
import { ContextMenu } from "radix-ui";
import { ChevronDownIcon, ChevronRightIcon, LinkIcon } from "lucide-react";
import {
  getDirectory,
  type DirectoryPage,
  type FileEntry,
} from "@/lib/api/workspace-files";
import { queryKeys } from "@/lib/query/query-keys";
import { fileDirectoryQueryOptions } from "@/lib/query/query-options";
import { HttpError } from "@/lib/http/http-error";
import { fileBrowser, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { ancestorsWithin } from "@/lib/files/file-tree-paths";
import type { FileScope } from "@/lib/files/file-scope";
import { WorkspaceFileIcon } from "@/components/workspace-files/file-icon";
import type { Capsule } from "@/lib/assistant/capsules";
import { cn } from "@/lib/utils";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";

type TreeItem = {
  id: string;
  entry: FileEntry;
  children: TreeItem[] | null;
  more?: boolean;
  error?: string;
  parent?: string;
  ignoredEmpty?: boolean;
};
const idOf = (path: string) => `file:${path}`;

/**
 * 文件浏览器的目录树：以浏览器状态里的根为根，按来源读目录（工作区与本机同一套），点文件即在同一个浏览器里看它。
 * 路径是来源自己的写法（工作区为相对根的路径，本机为 `LocalPath.text`），展开状态存在 `file-browser-store`。
 */
export function FileTree({
  scope,
  browserKey,
  rootName,
  reveal,
  revision,
  label,
  testId,
  ignoring,
}: {
  scope: FileScope;
  browserKey: string;
  rootName: string;
  reveal: number;
  revision: string;
  /** 树的读屏名称。 */
  label: string;
  testId: string;
  ignoring: FileIgnoring;
}) {
  const pendingFocus = useRef<string | null>(null);
  const bridge = useReferenceBridge();
  const files = useFileBrowserStore((s) => fileBrowser(s.byKey, browserKey));
  const patch = useFileBrowserStore((s) => s.patch);
  const open = useFileBrowserStore((s) => s.open);
  const queryClient = useQueryClient();
  const { expanded, root } = files;
  // 展开项都在根下：根只会往上换（`reroot`），已展开的目录仍是新根的后代。
  const activeDirectories = expanded.filter((path) =>
    ancestorsWithin(root, path).every((parent) => expanded.includes(parent)),
  );
  const results = useQueries({
    queries: activeDirectories.map((path) => fileDirectoryQueryOptions(scope, root, path, revision)),
  });
  const loadingMore = useRef(new Map<string, AbortController>());
  useEffect(() => {
    const pending = loadingMore.current;
    return () => {
      for (const controller of pending.values()) controller.abort();
      pending.clear();
    };
  }, [scope, root, revision]);
  const [pageErrors, setPageErrors] = useState<Record<string, string>>({});
  const loadMore = useCallback(
    async (path: string) => {
      const key = queryKeys.fileDirectory(scope, root, path, revision);
      const current = queryClient.getQueryData<DirectoryPage>(key);
      if (!current?.next_cursor || loadingMore.current.has(path)) return;
      const controller = new AbortController();
      loadingMore.current.set(path, controller);
      try {
        const next = await getDirectory(
          scope,
          root,
          path,
          current.next_cursor,
          controller.signal,
        );
        queryClient.setQueryData<DirectoryPage>(key, (value) =>
          value === current
            ? { ...next, entries: [...current.entries, ...next.entries] }
            : value,
        );
        setPageErrors((previous) => {
          const errors = { ...previous };
          delete errors[path];
          return errors;
        });
      } catch (error) {
        if (controller.signal.aborted) return;
        if (error instanceof HttpError && error.status === 409)
          await queryClient.invalidateQueries({ queryKey: key });
        else
          setPageErrors((previous) => ({
            ...previous,
            [path]: userErrorMessage(error, "加载失败"),
          }));
      } finally {
        loadingMore.current.delete(path);
      }
    },
    [queryClient, scope, root, revision],
  );
  const byPath = new Map(
    activeDirectories.map((path, i) => [path, results[i]]),
  );
  const build = (entry: FileEntry): TreeItem => {
    if (entry.kind !== "directory")
      return { id: idOf(entry.path), entry, children: null };
    const query = byPath.get(entry.path);
    const children = query?.data?.entries.map(build) ?? [];
    if (expanded.includes(entry.path) && !query?.data)
      children.push({
        id: `loading:${entry.path}`,
        entry: {
          ...entry,
          name: query?.error
            ? userErrorMessage(query.error, "目录加载失败")
            : "加载中…",
        },
        children: null,
        parent: entry.path,
        error: query?.error
          ? userErrorMessage(query.error, "目录加载失败")
          : undefined,
      });
    if (
      expanded.includes(entry.path) &&
      query?.data?.total === 0 &&
      query.data.hidden_count > 0
    )
      children.push({
        id: `ignored-empty:${entry.path}`,
        entry: { ...entry, name: "此目录中的内容已被忽略" },
        children: null,
        parent: entry.path,
        ignoredEmpty: true,
      });
    if (query?.data?.next_cursor)
      children.push({
        id: `more:${entry.path}`,
        entry: { ...entry, name: pageErrors[entry.path] ?? "加载更多…" },
        children: null,
        more: true,
        parent: entry.path,
        error: pageErrors[entry.path],
      });
    return { id: idOf(entry.path), entry, children };
  };
  const model = [
    build({
      path: root,
      name: rootName,
      kind: "directory",
      symlink: false,
      hint: null,
    }),
  ];
  const tree = useRef<TreeApi<TreeItem> | undefined>(undefined);
  const [container, { height }] = useElementSize<HTMLDivElement>();
  const openState = useMemo(
    () => Object.fromEntries(expanded.map((path) => [idOf(path), true])),
    [expanded],
  );
  useEffect(() => {
    for (const node of tree.current?.visibleNodes ?? []) {
      if (
        node.data.entry.kind !== "directory" ||
        node.data.parent !== undefined
      )
        continue;
      const shouldOpen = expanded.includes(node.data.entry.path);
      if (node.isOpen !== shouldOpen) {
        if (shouldOpen) node.open();
        else node.close();
      }
    }
  }, [expanded, results]);
  useEffect(() => {
    if (pendingFocus.current === null) return;
    const target = tree.current?.get(idOf(pendingFocus.current));
    if (target) {
      target.focus();
      pendingFocus.current = null;
    }
  }, [revision, results]);
  const pendingReveal = useRef(false);
  const lastReveal = useRef(0);
  useEffect(() => {
    if (reveal !== lastReveal.current) {
      pendingReveal.current = true;
      lastReveal.current = reveal;
    }
    if (!files.current || !pendingReveal.current) return;
    const path = files.current;
    const parents = ancestorsWithin(root, path);
    if (parents.some((parent) => !expanded.includes(parent))) {
      patch(browserKey, { expanded: [...new Set([...expanded, ...parents])] });
      return;
    }
    if (tree.current?.get(idOf(path))) {
      tree.current.scrollTo(idOf(path));
      pendingReveal.current = false;
      return;
    }
    for (const parent of parents) {
      const data = byPath.get(parent)?.data;
      if (data?.next_cursor) void loadMore(parent);
    }
  });
  return (
    <div
      ref={container}
      className="flex min-h-0 flex-1 flex-col"
      onKeyDown={(event) => {
        if (isContextMenuKey(event)) {
          const row = tree.current?.focusedNode;
          if (!row) return;
          const trigger = container.current?.querySelector<HTMLElement>(
            `[data-file-path="${CSS.escape(row.data.entry.path)}"]`,
          );
          if (!trigger) return;
          openContextMenuAt(event, trigger);
        }
      }}
      data-testid={testId}
    >
      {height > 0 && (
        <Tree<TreeItem>
          ref={tree}
          dndRootElement={container.current}
          data={model}
          width="100%"
          height={height}
          rowHeight={26}
          indent={16}
          openByDefault={false}
          initialOpenState={openState}
          disableDrag
          disableDrop
          disableEdit
          aria-label={label}
          onToggle={(id) => {
            const node = tree.current?.get(id);
            if (!node) return;
            const path = node.data.entry.path;
            const next = new Set(
              fileBrowser(useFileBrowserStore.getState().byKey, browserKey).expanded,
            );
            if (node.isOpen) next.add(path);
            else next.delete(path);
            patch(browserKey, { expanded: [...next] });
          }}
          onActivate={(node) => {
            if (node.data.entry.kind === "file")
              open(browserKey, node.data.entry.path);
          }}
        >
          {(props) => (
            <FileRow
              {...props}
              scope={scope}
              root={root}
              ignoring={{
                pending: ignoring.pending,
                onManage: ignoring.onManage,
                ignore: (paths) => {
                  // 焦点回到未被本次操作隐藏的祖先；不触发文件激活或关闭阅读标签。
                  let parent = paths[0].split("/").slice(0, -1).join("/");
                  while (
                    parent &&
                    paths.some(
                      (path) => parent === path || parent.startsWith(`${path}/`),
                    )
                  )
                    parent = parent.split("/").slice(0, -1).join("/");
                  pendingFocus.current = parent;
                  void ignoring.change(paths, true).then((ok) => {
                    if (!ok) pendingFocus.current = null;
                  });
                },
              }}
              canAdd={!!bridge?.canAdd(scope.composerWorkspaceId)}
              addCapsules={(capsules) => bridge?.add(scope.composerWorkspaceId, capsules)}
              loadMore={loadMore}
              retry={(path) => {
                void queryClient.invalidateQueries({
                  queryKey: queryKeys.fileDirectory(
                    scope,
                    root,
                    path,
                    revision,
                  ),
                });
              }}
            />
          )}
        </Tree>
      )}
    </div>
  );
}

function FileRow({
  node,
  style,
  scope,
  loadMore,
  retry,
  root,
  canAdd,
  addCapsules,
  ignoring,
}: NodeRendererProps<TreeItem> & {
  scope: FileScope;
  root: string;
  ignoring: { pending: boolean; onManage: () => void; ignore: (paths: string[]) => void };
  /** 有可用的对话输入框（`bridge.canAdd`）；否则「添加到对话」禁用。 */
  canAdd: boolean;
  addCapsules: (capsules: Capsule[]) => void;
  loadMore: (path: string) => Promise<void>;
  retry: (path: string) => void;
}) {
  const item = node.data;
  useEffect(() => {
    if (item.more && !item.error) void loadMore(item.parent!);
  }, [item.more, item.error, item.parent, loadMore]);
  const copy = (label: string, value: string) => copyText(value, {
    success: "路径已复制",
    logEvent: "file_path_copy_failed",
    logData: { label, source: "file_tree" },
  });
  if (item.ignoredEmpty)
    return (
      <div
        style={style}
        className="flex items-center gap-2 px-3 text-xs text-muted-foreground"
      >
        <span className="truncate" title={item.entry.name}>
          {item.entry.name}
        </span>
        <button
          type="button"
          className="focus-ring shrink-0 rounded underline underline-offset-2"
          onClick={ignoring.onManage}
        >
          管理忽略项
        </button>
      </div>
    );
  if (item.parent !== undefined)
    return (
      <div style={style} className="px-3 text-xs text-muted-foreground">
        <button
          type="button"
          onClick={() =>
            item.more ? void loadMore(item.parent!) : retry(item.parent!)
          }
        >
          {item.entry.name}
          {item.error ? " · 重试" : ""}
        </button>
      </div>
    );
  return (
    <ContextMenu.Root>
      <ContextMenu.Trigger asChild>
        <div
          style={style}
          data-file-path={item.entry.path}
          title={item.entry.hint ?? scope.absolutePath(item.entry.path)}
          className={cn(
            "flex cursor-default items-center gap-1.5 rounded-md px-1 text-sm hover:bg-muted/60",
            node.isSelected && "bg-muted",
            node.isFocused && "ring-1 ring-inset ring-primary/40",
          )}
          onClick={(event) => {
            event.stopPropagation();
            node.handleClick(event);
          }}
          onDoubleClick={() => {
            if (item.entry.kind === "directory") node.toggle();
          }}
        >
          {node.isInternal ? (
            <button
              type="button"
              tabIndex={-1}
              className="flex size-5 shrink-0 items-center justify-center"
              aria-label={`${node.isOpen ? "收起" : "展开"}目录 ${item.entry.name}`}
              onClick={(event) => {
                event.stopPropagation();
                if (node.isInternal) node.toggle();
              }}
            >
              {node.isInternal &&
                (node.isOpen ? (
                  <ChevronDownIcon className="size-3.5" />
                ) : (
                  <ChevronRightIcon className="size-3.5" />
                ))}
            </button>
          ) : (
            <span aria-hidden="true" className="size-5 shrink-0" />
          )}
          <WorkspaceFileIcon
            name={item.entry.name}
            folder={item.entry.kind === "directory"}
            open={node.isOpen}
          />
          <span className="truncate">{item.entry.name}</span>
          {item.entry.symlink && <LinkIcon className="size-3 shrink-0" />}
          {item.entry.hint && (
            <span className="ml-auto text-xs text-muted-foreground">
              不可展开
            </span>
          )}
        </div>
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className={cn(MENU_CONTENT_CLASS, "min-w-40")}
          // Portal 的 React 事件仍会冒泡到树；菜单焦点和方向键由 Radix 独占。
          onFocus={(event) => event.stopPropagation()}
          onBlur={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {/* 条目有对应胶囊才能加（本机文件夹没有，见 `FileScope.entryCapsule`）。 */}
          {item.entry.kind !== "unavailable" && scope.entryCapsule(item.entry) && (
            <ContextMenu.Item
              disabled={!canAdd}
              className={cn(MENU_ITEM_CLASS, "data-[disabled]:opacity-50")}
              onSelect={() =>
                addCapsules(
                  (node.isSelected
                    ? node.tree.selectedNodes
                        .filter((n) => n.data.parent === undefined && n.data.entry.kind !== "unavailable")
                        .map((n) => n.data.entry)
                    : [item.entry]
                  ).flatMap((entry) => scope.entryCapsule(entry) ?? []),
                )
              }
            >
              添加到对话
            </ContextMenu.Item>
          )}
          {scope.copyablePaths(item.entry.path).map(({ label, value }) => (
            <ContextMenu.Item key={label} className={MENU_ITEM_CLASS} onSelect={() => void copy(label, value)}>
              {label}
            </ContextMenu.Item>
          ))}
          <IgnoreMenuItem
            paths={(node.isSelected ? node.tree.selectedNodes : [node])
              .filter(
                (selected) =>
                  selected.data.parent === undefined &&
                  selected.data.entry.path !== root,
              )
              .map((selected) => selected.data.entry.path)}
            directory={item.entry.kind === "directory"}
            pending={ignoring.pending}
            onIgnore={ignoring.ignore}
          />
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
