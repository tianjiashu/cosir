import { create } from "zustand";

import { useDockStore } from "@/lib/dock/dock-store";
import { LocalFolderDockTab } from "@/lib/dock/dock-tab";
import type { LineRange } from "@/lib/links/resolve-link";
import { frontendLog } from "@/lib/logging/frontend-log";
import { workspaceRemoval } from "@/lib/removal/removal-registry";
import { ancestorsWithin } from "./file-tree-paths";

/**
 * 一个文件浏览器的状态（界面状态，不进后端、不落盘）：根、此刻看的文件、展开的目录、目录栏的宽度与开合。
 * 路径是来源自己的写法（工作区为相对根的路径，本机为 `LocalPath.text`），所以本机标签换根时当前文件与展开项原样有效。
 * 每个文件读到哪、怎么看不在这里，归 `lib/files/reading-state-store`。
 */
export type FileBrowserState = {
  /** 目录树的根：工作区为 `""`，本机标签为某个绝对目录。 */
  root: string;
  current: string | null;
  expanded: string[];
  treeWidth: number;
  treeVisible: boolean;
  browsing: boolean;
  /** 目录栏文件名搜索框里的文字；改动即撤销已提交的搜索，按 Enter 才提交（两种来源都有）。 */
  searchText: string;
  /** 已提交的文件名搜索；`id` 让同一个词再搜一次也重新开始。入口可显式发起「查找同名文件」（`searchFilename`）。 */
  searchRequest: { query: string; id: number; navigation?: { lines?: LineRange } } | null;
};

const fresh = (root: string): FileBrowserState => ({
  root,
  current: null,
  expanded: [root],
  treeWidth: 230,
  treeVisible: true,
  browsing: true,
  searchText: "",
  searchRequest: null,
});
const EMPTY_WORKSPACE_BROWSER = fresh("");

/** 工作区「文件」标签的浏览器键；同一工作区的会话共用一份。 */
const WORKSPACE_PREFIX = "workspace:";
export const workspaceBrowserKey = (workspaceId: number) => `${WORKSPACE_PREFIX}${workspaceId}`;
const LOCAL_PREFIX = "local:";
/** 本机标签的浏览器键（`LocalFolderDockTab.id`）。 */
export const localBrowserKey = (tabId: string) => `${LOCAL_PREFIX}${tabId}`;

type FileBrowserStore = {
  /** 用户导航的单调序号，包括重新选择同一文件；异步打开只提交最新意图。 */
  navigationId: number;
  beginNavigation: () => number;
  byKey: Record<string, FileBrowserState>;
  patch: (key: string, patch: Partial<FileBrowserState>) => void;
  /** 建一个以 `root` 为根的本机浏览器；须与把标签放进停靠区（`show`）在同一同步段，否则会被对账当成没人引用丢掉。 */
  create: (key: string, root: string) => void;
  /** 把根换到 `root`（本机标签往上看）：路径是绝对的，当前文件与展开项不用换算，只补上新根。 */
  reroot: (key: string, root: string) => void;
  /** 换成看 `path`（替换当前文件）；窄面板时从浏览切到阅读。不动目录树，定位由用户在路径行发起。 */
  open: (key: string, path: string) => void;
  /** 不看任何文件（当前文件不存在时由用户关掉）。 */
  clear: (key: string) => void;
  /** 在目录栏里展开到 `path` 并亮出目录栏（窄面板时从阅读切到浏览）。 */
  revealDirectory: (key: string, path: string) => void;
  /** 提交一次文件名搜索并亮出目录栏（窄面板时从阅读切到浏览）。 */
  searchFilename: (key: string, query: string, navigation?: { lines?: LineRange }) => void;
};

/**
 * 文件浏览器的状态，按浏览器键存放（`workspaceBrowserKey` / `localBrowserKey`）。
 *
 * - 工作区浏览器第一次用到时按根 `""` 现建（那就是它的根），工作区删除后随 `workspaceRemoval` 释放。
 * - 本机浏览器与它的标签同生同死，但「有哪些本机标签」的事实源是停靠区各会话的 `order`：开标签时 `create`，之后
 *   停靠区每次变化都对账（见文件末尾），不在任何会话 `order` 里的本机浏览器即释放（关标签、崩溃兜底关闭、删除会话
 *   都走这一处）。本机键缺失时的写入不现建（根 `""` 是工作区的写法，本机没有这个位置），记 WARNING 后丢弃。
 */
export const useFileBrowserStore = create<FileBrowserStore>()((set, get) => {
  const update = (key: string, change: (browser: FileBrowserState) => Partial<FileBrowserState>, navigate = true) =>
    set((state) => {
      const existing = state.byKey[key];
      if (existing === undefined && key.startsWith(LOCAL_PREFIX)) {
        void frontendLog("WARNING", "local_file_browser_write_dropped", "本机浏览器已释放，丢弃对它的写入", { data: { key } });
        return state;
      }
      const browser = existing ?? fresh("");
      return {
        navigationId: navigate ? state.navigationId + 1 : state.navigationId,
        byKey: { ...state.byKey, [key]: { ...browser, ...change(browser) } },
      };
    });
  return {
    navigationId: 0,
    beginNavigation: () => {
      const navigationId = get().navigationId + 1;
      set({ navigationId });
      return navigationId;
    },
    byKey: {},
    patch: (key, patch) => update(key, () => patch, "searchRequest" in patch),
    create: (key, root) => set((state) => ({ byKey: { ...state.byKey, [key]: fresh(root) } })),
    reroot: (key, root) => update(key, (browser) => ({ root, expanded: [...new Set([...browser.expanded, root])] })),
    open: (key, path) => update(key, () => ({ current: path, browsing: false })),
    clear: (key) => update(key, () => ({ current: null })),
    revealDirectory: (key, path) => update(key, (browser) => ({
      expanded: [...new Set([...browser.expanded, ...ancestorsWithin(browser.root, path), path])],
      treeVisible: true,
      browsing: true,
    })),
    searchFilename: (key, query, navigation) => update(key, (browser) => ({
      searchText: query,
      searchRequest: { query, id: (browser.searchRequest?.id ?? 0) + 1, navigation },
      treeVisible: true,
      browsing: true,
    })),
  };
});

/** 一个浏览器的状态；工作区还没用过时是根为 `""` 的初始状态（本机浏览器在它的标签存在期间一定有状态）。 */
export const fileBrowser = (byKey: Record<string, FileBrowserState>, key: string) => byKey[key] ?? EMPTY_WORKSPACE_BROWSER;

/**
 * 本机浏览器按停靠区对账：同一 id 只要还有会话的 `order` 引用就保留。`create` 与 `show` 在同一同步段
 * （`useOpenLocalPath`），中间没有停靠区写入，所以刚建的浏览器不会在挂上标签前被这里丢掉。
 */
useDockStore.subscribe((dock, previous) => {
  if (dock.bySession === previous.bySession) return;
  const referenced = new Set(Object.values(dock.bySession).flatMap((session) =>
    session.order.filter(LocalFolderDockTab.isKey).map((key) => localBrowserKey(LocalFolderDockTab.idOf(key)))));
  const released = Object.keys(useFileBrowserStore.getState().byKey).filter((key) => key.startsWith(LOCAL_PREFIX) && !referenced.has(key));
  if (released.length === 0) return;
  useFileBrowserStore.setState((state) => {
    const byKey = { ...state.byKey };
    for (const key of released) delete byKey[key];
    return { byKey };
  });
  void frontendLog("INFO", "local_file_browsers_released", "本机标签已离开停靠区，释放浏览状态", { data: { keys: released } });
});

// 工作区删除后释放它的浏览器；本机浏览器随上面的停靠区对账释放，不经这里。
workspaceRemoval.register("file-browser", (isGone) => {
  const { byKey } = useFileBrowserStore.getState();
  const gone = Object.keys(byKey).filter((key) => key.startsWith(WORKSPACE_PREFIX) && isGone(Number(key.slice(WORKSPACE_PREFIX.length))));
  if (gone.length === 0) return [];
  const kept = { ...byKey };
  for (const key of gone) delete kept[key];
  useFileBrowserStore.setState({ byKey: kept });
  return gone.map((key) => Number(key.slice(WORKSPACE_PREFIX.length)));
});
