import { afterEach, describe, expect, it } from "vitest";

import { LocalFileScope, WorkspaceFileScope } from "@/lib/files/file-scope";
import { useFileWatchStore } from "@/lib/files/file-watch-store";

const seven = WorkspaceFileScope.of(7, "/ws/seven");
const nine = WorkspaceFileScope.of(9, "/ws/nine");

const registered = () => Object.fromEntries(Object.entries(useFileWatchStore.getState().byScope).map(([key, entry]) => [key, entry.paths]));
afterEach(() => useFileWatchStore.setState({ byScope: {} }));

// 目的：监听连接按来源开合；潜在缺陷：一方撤销把另一方还在用的路径一起删掉，或登记清零后连接不关。
describe("useFileWatchStore", () => {
  it("同一路径按登记次数计，最后一方撤销才移除；来源登记清零即消失", () => {
    const { register } = useFileWatchStore.getState();
    const panel = register(seven, ["src", "docs"]);
    const session = register(seven, ["src/a.png", "src"]);
    const other = register(nine, ["x.md"]);
    expect(registered()).toEqual({ "workspace:7": { src: 2, docs: 1, "src/a.png": 1 }, "workspace:9": { "x.md": 1 } });
    panel();
    expect(registered()["workspace:7"]).toEqual({ src: 1, "src/a.png": 1 });
    session();
    other();
    expect(registered()).toEqual({});
  });

  it("重复路径只登记一次，空集合不登记", () => {
    const { register } = useFileWatchStore.getState();
    const release = register(seven, ["a", "a"]);
    expect(registered()["workspace:7"]).toEqual({ a: 1 });
    release();
    register(LocalFileScope.instance, [])();
    expect(registered()).toEqual({});
  });
});
