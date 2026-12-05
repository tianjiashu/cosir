import { beforeEach, describe, expect, it } from "vitest";
import { workspaceRemoval } from "@/lib/removal/removal-registry";
import { fileBrowser, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { useDockStore } from "@/lib/dock/dock-store";
import { LocalFileScope, WorkspaceFileScope } from "@/lib/files/file-scope";
import { useReadingStateStore } from "@/lib/files/reading-state-store";
import { BackgroundTasksDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { beginFileNavigation } from "@/lib/files/file-navigation";
import { queryKeys } from "@/lib/query/query-keys";

describe("workspace file sessions", () => {
  beforeEach(() => {
    useFileBrowserStore.setState({ byKey: {} });
    useReadingStateStore.setState({ positions: {}, preferences: {} });
  });
  // 目的：一次只看一个文件；潜在缺陷：工作区之间串了当前文件。
  it("打开即替换当前文件，工作区之间隔离", () => {
    const store = useFileBrowserStore.getState();
    const files = (key: string) => fileBrowser(useFileBrowserStore.getState().byKey, key);
    store.open("workspace:1", "main.py");
    store.open("workspace:1", "config.json");
    store.open("workspace:2", "other.py");
    expect(files("workspace:1").current).toBe("config.json");
    expect(files("workspace:1").browsing).toBe(false);
    store.clear("workspace:1");
    expect(files("workspace:1").current).toBeNull();
    workspaceRemoval.removed([1]);
    expect(files("workspace:2").current).toBe("other.py");
  });
  // 目的：阅读状态按文件记，两种来源共用；潜在缺陷：换文件清掉读过文件的位置，同名路径在不同来源间串用，删工作区不释放。
  it("阅读位置与选择按文件记，换文件保留，按来源释放", () => {
    const reading = useReadingStateStore.getState();
    const workspace = WorkspaceFileScope.of(1, "/ws/one");
    const main = workspace.source("main.py");
    const local = LocalFileScope.instance.source("/tmp/main.py");
    reading.position(main, { offset: 100, anchor: { line: 12, offset: 4 } });
    reading.preference(main, { view: "source", wrap: true });
    reading.position(local, { offset: 7 });
    const state = () => useReadingStateStore.getState();
    expect(state().positions[main.key].anchor).toEqual({ line: 12, offset: 4 });
    expect(state().preferences[main.key]).toEqual({ view: "source", wrap: true });
    expect(state().positions[local.key].offset).toBe(7);
    workspaceRemoval.removed([1]);
    expect(state().positions[main.key]).toBeUndefined();
    expect(state().preferences[main.key]).toBeUndefined();
    expect(state().positions[local.key].offset).toBe(7);
  });
  // 目的：目录链接是否成环按树根判定；潜在缺陷：本机目录请求不带根（后端 422），或换根后沿用旧根的缓存。
  it("目录请求与缓存按树根区分：本机带根，工作区的根后端已知", () => {
    const local = LocalFileScope.instance;
    expect(new URL(local.directoryUrl("/home", "/home/dotfiles", undefined), "http://x").searchParams.get("root")).toBe("/home");
    expect(WorkspaceFileScope.of(1, "/ws/one").directoryUrl("", "src", "t:1")).toBe("/workspaces/1/files/directory?path=src&cursor=t%3A1");
    expect(queryKeys.fileDirectory(local, "/home", "/home/dotfiles", "")).not.toEqual(
      queryKeys.fileDirectory(local, "/home/dotfiles", "/home/dotfiles", ""),
    );
  });
  // 目的：文件名搜索两种来源同一条流，差别只在树根；潜在缺陷：本机搜索打到工作区接口，或不带根（后端 422、搜到根外）。
  it("文件名搜索：两种来源各打自己的接口，本机带树根", () => {
    const workspace = WorkspaceFileScope.of(1, "/ws/one");
    expect(workspace.url("search")).toBe("/workspaces/1/files/search");
    expect(workspace.filenameSearchBody("", "main", false)).toEqual({ query: "main", include_directories: false });
    expect(LocalFileScope.instance.url("search")).toBe("/local-files/search");
    expect(LocalFileScope.instance.filenameSearchBody("/tmp/outside", "notes", false))
      .toEqual({ query: "notes", include_directories: false, root: "/tmp/outside" });
  });
  // 目的：隐藏规则系统级、按绝对路径；潜在缺陷：工作区把相对路径写进规则（换个工作区同名路径也被隐藏），
  // 对话框把别处的规则当成本工作区的相对路径显示。
  it("隐藏规则：来源路径换成绝对路径，规则里的绝对路径按来源写回", () => {
    const workspace = WorkspaceFileScope.of(1, "/ws/one");
    expect(workspace.visibilityPath("src/main.py")).toBe("/ws/one/src/main.py");
    expect(workspace.visibilityPath("")).toBe("/ws/one");
    expect(workspace.describeIgnoredPath("/ws/one/src", "")).toEqual({ label: "src", inTree: true });
    expect(workspace.describeIgnoredPath("/ws/one", "")).toEqual({ label: ".", inTree: true });
    expect(workspace.describeIgnoredPath("/ws/oneother/src", "")).toEqual({ label: "/ws/oneother/src", inTree: false });
    const local = LocalFileScope.instance;
    expect(local.visibilityPath("/tmp/outside/sub")).toBe("/tmp/outside/sub");
    expect(local.describeIgnoredPath("/tmp/outside/sub", "/tmp/outside")).toEqual({ label: "/tmp/outside/sub", inTree: true });
    expect(local.describeIgnoredPath("/ws/one/src", "/tmp/outside")).toEqual({ label: "/ws/one/src", inTree: false });
  });
  it("在目录中显示：展开全部祖先与目录本身，亮出目录栏", () => {
    const store = useFileBrowserStore.getState();
    store.open("workspace:1", "src/a.ts");
    store.revealDirectory("workspace:1", "apps/backend");
    const files = fileBrowser(useFileBrowserStore.getState().byKey, "workspace:1");
    expect(files.expanded).toEqual(["", "apps", "apps/backend"]);
    expect(files).toMatchObject({ treeVisible: true, browsing: true, current: "src/a.ts" });
  });
  // 目的：本机浏览器往上换根时已打开的文件与展开项原样有效；潜在缺陷：换根丢了当前文件或展开状态，新根没展开。
  it("本机浏览器换根：路径是绝对的，当前文件与展开项保留，新根展开", () => {
    const store = useFileBrowserStore.getState();
    store.create("local:1", "/Users/me/report");
    store.open("local:1", "/Users/me/report/a.csv");
    store.revealDirectory("local:1", "/Users/me/report/sub");
    store.reroot("local:1", "/Users/me");
    expect(fileBrowser(useFileBrowserStore.getState().byKey, "local:1")).toMatchObject({
      root: "/Users/me",
      current: "/Users/me/report/a.csv",
      expanded: ["/Users/me/report", "/Users/me/report/sub", "/Users/me"],
    });
  });
  // 目的：慢的打开在用户换了看的东西后不再抢回「文件」；潜在缺陷：别的会话的面板变化也作废本会话的导航，或收起后仍打开旧标签。
  it("文件导航只随发起会话的右侧面板变化作废", () => {
    useDockStore.setState({ open: false, maximized: false, bySession: {} });
    useDockStore.getState().show(1, WorkspaceFilesDockTab.KEY);
    const navigation = beginFileNavigation(1);
    useDockStore.getState().show(2, BackgroundTasksDockTab.KEY);
    expect(navigation.isCurrent()).toBe(true);
    useDockStore.getState().show(1, BackgroundTasksDockTab.KEY);
    expect(navigation.isCurrent()).toBe(false);
    navigation.release();
    const collapsed = beginFileNavigation(1);
    useDockStore.getState().collapse();
    expect(collapsed.isCurrent()).toBe(false);
    collapsed.release();
  });
});
