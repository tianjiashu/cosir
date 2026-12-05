import { create } from "zustand";

import type { LineRange } from "@/lib/links/resolve-link";
import type { ReadingAnchor } from "@/lib/reading/reading-anchor";
import { workspaceRemoval } from "@/lib/removal/removal-registry";
import { WorkspaceFileScope, type FileSource } from "./file-scope";

export type ReadingPosition = {
  offset: number;
  before?: number;
  tail?: boolean;
  /** 阅读位置（按行，渲染与源码视图共用；见 `ReadingAnchor`）；没有时从这一段的开头读。 */
  anchor?: ReadingAnchor;
  encoding?: string;
  /** 待定位的行范围（链接带行号打开时写入）；文本预览选中并居中后清除，之后照常按 `anchor` 恢复。 */
  reveal?: LineRange;
  /** 待定位的 PDF 页码（引用带页码打开时写入）；PDF 预览跳转后清除。 */
  revealPage?: number;
};
/** 有渲染形态的文件（Markdown、SVG、无内置预览的二进制）看渲染结果还是源码；纯文本只有源码。 */
export type ReadingView = "rendered" | "source";
export type ReadingPreference = {
  wrap?: boolean;
  view?: ReadingView;
};

/**
 * 每个文件读到哪、怎么看（界面状态，不进后端、不落盘），按 `FileSource.key` 记：工作区文件与本机文件同一份结构，
 * 换文件、关掉标签都保留，切回读过的文件接着读。工作区删除后，它名下文件的状态随 `workspaceRemoval` 释放；
 * 本机文件的不释放（路径不随任何实体删除）。
 */
export const useReadingStateStore = create<{
  positions: Record<string, ReadingPosition>;
  preferences: Record<string, ReadingPreference>;
  position: (source: FileSource, patch: Partial<ReadingPosition>) => void;
  preference: (source: FileSource, patch: ReadingPreference) => void;
}>((set) => ({
  positions: {},
  preferences: {},
  position: (source, patch) =>
    set((state) => ({
      positions: { ...state.positions, [source.key]: { ...(state.positions[source.key] ?? { offset: 0 }), ...patch } },
    })),
  preference: (source, patch) =>
    set((state) => ({
      preferences: { ...state.preferences, [source.key]: { ...state.preferences[source.key], ...patch } },
    })),
}));

workspaceRemoval.register("reading-state", (isGone) => {
  const released = new Set<number>();
  const keep = <T,>(entries: Record<string, T>) => {
    const gone = Object.keys(entries).filter((key) => {
      const workspaceId = WorkspaceFileScope.workspaceIdOf(key);
      if (workspaceId === null || !isGone(workspaceId)) return false;
      released.add(workspaceId);
      return true;
    });
    if (gone.length === 0) return entries;
    const kept = { ...entries };
    for (const key of gone) delete kept[key];
    return kept;
  };
  const { positions, preferences } = useReadingStateStore.getState();
  const nextPositions = keep(positions);
  const nextPreferences = keep(preferences);
  if (released.size) useReadingStateStore.setState({ positions: nextPositions, preferences: nextPreferences });
  return [...released];
});

/** 一个文件的阅读位置；没读过为 undefined。 */
export const useReadingPosition = (source: FileSource) => useReadingStateStore((state) => state.positions[source.key]);
/** 一个文件的阅读选择；没选过为 undefined。 */
export const useReadingPreference = (source: FileSource) => useReadingStateStore((state) => state.preferences[source.key]);
