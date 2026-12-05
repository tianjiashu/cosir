import { create } from "zustand";

import { sessionRemoval } from "@/lib/removal/removal-registry";

/** 看板正在看的子会话（任意委派会话，含孙会话）。 */
export type BoardFocus = { sessionId: number; title: string };

/** 一个会话的看板视图：在列表还是哪个子会话详情，以及一次性的定位意图（看板行的 `key`，滚到后清掉）。 */
type BoardView = {
  readonly focus: BoardFocus | null;
  readonly reveal: string | null;
};

const EMPTY_BOARD_VIEW: BoardView = { focus: null, reveal: null };

type BoardViewState = {
  /** 按看板所属会话存放：换会话再回来仍在原来的列表或详情。只是界面状态，不持久化。 */
  bySession: Readonly<Record<number, BoardView>>;
  /** 给 `focus` 进子会话详情，给 `revealRowKey` 回到列表并定位那一行，都不给只回到列表。 */
  open: (ownerSessionId: number, input: { focus?: BoardFocus; revealRowKey?: string }) => void;
  setFocus: (ownerSessionId: number, focus: BoardFocus | null) => void;
  /** 定位已完成；一次性意图不留着，否则行重新挂载时会再定位一次。 */
  consumeReveal: (ownerSessionId: number) => void;
};

/**
 * 后台任务看板的阅读状态。看板数据本身在 `background-tasks-store`（会话页的镜像），这里只记「用户在看哪里」，
 * 所以关闭停靠区的看板标签、收起面板都不丢它。
 */
export const useBoardViewStore = create<BoardViewState>()((set) => {
  const update = (ownerSessionId: number, change: (view: BoardView) => BoardView) => set((state) => ({
    bySession: { ...state.bySession, [ownerSessionId]: change(state.bySession[ownerSessionId] ?? EMPTY_BOARD_VIEW) },
  }));
  return {
    bySession: {},
    open: (ownerSessionId, { focus, revealRowKey }) => update(ownerSessionId, () => ({ focus: focus ?? null, reveal: revealRowKey ?? null })),
    setFocus: (ownerSessionId, focus) => update(ownerSessionId, (view) => ({ ...view, focus })),
    consumeReveal: (ownerSessionId) => update(ownerSessionId, (view) => ({ ...view, reveal: null })),
  };
});

// 删除会话后：丢掉它们的视图，正在看的子会话被删的回到列表（这也算释放了那个子会话的状态）。
sessionRemoval.register("board-view", (isGone) => {
  const released: number[] = [];
  const bySession: Record<number, BoardView> = {};
  for (const [id, view] of Object.entries(useBoardViewStore.getState().bySession)) {
    if (isGone(Number(id))) {
      released.push(Number(id));
      continue;
    }
    if (view.focus !== null && isGone(view.focus.sessionId)) {
      released.push(view.focus.sessionId);
      bySession[Number(id)] = { ...view, focus: null };
    } else {
      bySession[Number(id)] = view;
    }
  }
  if (released.length) useBoardViewStore.setState({ bySession });
  return released;
});

export function useBoardView(ownerSessionId: number): BoardView {
  return useBoardViewStore((state) => state.bySession[ownerSessionId] ?? EMPTY_BOARD_VIEW);
}
