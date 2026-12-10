import { useEffect } from "react";
import { create } from "zustand";

import type { FileScope } from "./file-scope";

/** 来源的身份 → 来源本身与「路径 → 登记次数」。 */
type Registrations = Record<string, { scope: FileScope; paths: Record<string, number> }>;

type FileWatchState = {
  byScope: Registrations;
  /** 登记一组路径，返回撤销函数；同一路径被多方登记时按次数计，最后一方撤销才移除。 */
  register: (scope: FileScope, paths: readonly string[]) => () => void;
};

function adjust(registrations: Registrations, scope: FileScope, paths: readonly string[], delta: 1 | -1): Registrations {
  const current = { ...registrations[scope.key]?.paths };
  for (const path of paths) {
    const count = (current[path] ?? 0) + delta;
    if (count > 0) current[path] = count;
    else delete current[path];
  }
  const next = { ...registrations };
  if (Object.keys(current).length) next[scope.key] = { scope, paths: current };
  else delete next[scope.key];
  return next;
}

/**
 * 文件监听的登记：「文件变了」的信号归来源（一个工作区，或本机），各界面只声明要看哪些路径。
 *
 * 登记方有三类：文件浏览器（工作区与本机文件夹标签：展开的目录、当前文件）、Markdown 引用的本地图片、会话订阅界面
 * （本会话产出的文件，工作区内外各登记到所属来源）。登记的就是画面上读的那个路径：后端只比对登记的路径本身（目录看条目增删、文件看内容），
 * 登记父目录感知不到文件内容的变化。`FileWatches`（挂在 AppLayout）为每个至少有一项登记的来源维持一条连接，
 * 登记清零即关闭。只是界面状态，不持久化。
 */
export const useFileWatchStore = create<FileWatchState>()((set) => ({
  byScope: {},
  register: (scope, paths) => {
    const unique = [...new Set(paths)];
    if (!unique.length) return () => {};
    set((state) => ({ byScope: adjust(state.byScope, scope, unique, 1) }));
    return () => set((state) => ({ byScope: adjust(state.byScope, scope, unique, -1) }));
  },
}));

/**
 * 在组件挂载期间登记路径。按排序后的路径集合比较：集合不变时不重新登记，调用方每次渲染传新数组也不会让连接抖动。
 * `scope` 为 null（没有工作区，或所在内容此刻看不见）时不登记；重新登记会重连，连上即整体重读，不漏变化。
 */
export function useWatchedPaths(scope: FileScope | null, paths: readonly string[]) {
  const register = useFileWatchStore((state) => state.register);
  const key = JSON.stringify([...new Set(paths)].sort());
  useEffect(() => {
    if (scope === null) return;
    return register(scope, JSON.parse(key) as string[]);
  }, [register, scope, key]);
}
