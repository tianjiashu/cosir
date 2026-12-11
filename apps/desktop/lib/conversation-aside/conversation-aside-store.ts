import { create } from "zustand";
import { persist } from "zustand/middleware";

import { preferenceStorage } from "@/lib/storage/preference-storage";

import type { ConversationAsidePlacement } from "./placement";

/** 会话侧栏的卡片 id；新增卡片时在这里登记，并在卡片注册表（`components/conversation-aside/aside-card-registry.tsx`）补齐实现。 */
export const CONVERSATION_ASIDE_CARD_IDS = ["context", "background-tasks", "outputs"] as const;
export type AsideCardId = (typeof CONVERSATION_ASIDE_CARD_IDS)[number];

/** 默认折叠的卡片：「上下文」几乎每个会话都有，平时只要标题行上的占比。 */
const DEFAULT_COLLAPSED: Partial<Record<AsideCardId, boolean>> = { context: true };

type ConversationAsidePreferences = {
  open: boolean;
  order: AsideCardId[];
  collapsed: Partial<Record<AsideCardId, boolean>>;
};

type ConversationAsideState = ConversationAsidePreferences & {
  /**
   * 侧栏此刻的摆放，`ConversationAsidePanel` 挂载时按视口写入、卸载时置回 null：null 即页面上没有侧栏（不在对话页，或对话
   * 还没开始）。页头开关据此判断要不要出现、在开关哪一种，不另判对话开始了没有。
   */
  placement: ConversationAsidePlacement | null;
  /** 窄屏浮层是否打开，不落盘：浮层盖在对话上，每次都由用户点开，宽屏的常驻偏好不带过来。 */
  floatOpen: boolean;
  setPlacement: (placement: ConversationAsidePlacement | null) => void;
  setVisible: (visible: boolean) => void;
  setCollapsed: (id: AsideCardId, collapsed: boolean) => void;
  setOrder: (order: AsideCardId[]) => void;
};

function isCardId(value: unknown): value is AsideCardId {
  return CONVERSATION_ASIDE_CARD_IDS.includes(value as AsideCardId);
}

/** 只接受当前完整偏好；结构不符时整体恢复默认值，不迁移卡片顺序或保留旧字段。 */
export function normalizeConversationAsidePreferences(raw: unknown): ConversationAsidePreferences {
  const defaults: ConversationAsidePreferences = { open: true, order: [...CONVERSATION_ASIDE_CARD_IDS], collapsed: { ...DEFAULT_COLLAPSED } };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return defaults;
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== 3 || typeof value.open !== "boolean"
    || !Array.isArray(value.order) || value.order.length !== CONVERSATION_ASIDE_CARD_IDS.length
    || !value.order.every(isCardId) || new Set(value.order).size !== value.order.length
    || typeof value.collapsed !== "object" || value.collapsed === null || Array.isArray(value.collapsed)
    || !Object.entries(value.collapsed).every(([id, folded]) => isCardId(id) && typeof folded === "boolean")) return defaults;
  return { open: value.open, order: value.order, collapsed: value.collapsed };
}

/**
 * 会话侧栏的界面偏好（开关、卡片顺序、各卡片是否折叠）：全局一份，所有 Session 共用，不是会话事实。
 * 页头按钮与侧栏都要实时读到同一份，所以是响应式 store，经 zustand `persist`（`preferenceStorage`）落盘；
 * 存储不可用（隐私模式等）时只在本次会话内生效。
 */
export const useConversationAsideStore = create<ConversationAsideState>()(persist(
  (set) => ({
    ...normalizeConversationAsidePreferences(undefined),
    placement: null,
    floatOpen: false,
    setPlacement: (placement) => set({ placement }),
    setVisible: (visible) => set((state) => (state.placement === "floating" ? { floatOpen: visible } : { open: visible })),
    setCollapsed: (id, collapsed) => set((state) => ({ collapsed: { ...state.collapsed, [id]: collapsed } })),
    setOrder: (order) => set({ order }),
  }),
  {
    name: "cosir:conversation-aside",
    storage: preferenceStorage<ConversationAsidePreferences>(),
    partialize: ({ open, order, collapsed }) => ({ open, order, collapsed }),
    merge: (persisted, current) => ({ ...current, ...normalizeConversationAsidePreferences(persisted) }),
  },
));

export const selectConversationAsideVisible = ({ placement, floatOpen, open }: ConversationAsideState): boolean => (placement === "floating" ? floatOpen : open);
