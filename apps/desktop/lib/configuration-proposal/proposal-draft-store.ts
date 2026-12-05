import { create } from "zustand";

import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";

/**
 * 一次配置提议在界面上的编辑态：勾选、每个条目改过的 payload、密钥值、选择替换的已有密钥、跳过登录的条目、审阅时选中的条目，
 * 以及上一次命令被拒的原因。
 *
 * 对话卡与停靠区的「配置变更」审阅读写同一份，所以在卡片里填的密钥、在审阅里改的字段两边一致。按 Session 与调用分桶，只在内存里：
 * 密钥值不能落进 localStorage（设计 3.3），刷新即清空；草稿也不是偏好，不跨重启。不放组件局部 state：对话是虚拟列表，
 * 卡片随滚动卸载，审阅标签关掉也会卸载。提议有了结局（应用、放弃）后草稿不再有人读，由命令成功时清掉密钥。
 */
export type ProposalDraft = {
  /** 取消勾选的条目（默认全选，所以只记例外）。 */
  unchecked: readonly string[];
  /** 用户改过的条目 payload（整份替换）；没改的条目不在这里，应用时以 `null` 交给后端。 */
  payloads: Readonly<Record<string, Record<string, unknown>>>;
  /** 密钥值（按槽 id）。 */
  secrets: Readonly<Record<string, string>>;
  /** 已有值的槽里，用户选了「替换」的那些。 */
  replacing: readonly string[];
  /** 待登录条目里，用户选了「跳过」的那些。 */
  skipped: readonly string[];
  /** 审阅右栏正在看的条目。 */
  selectedItemId: string | null;
  /** 上一次命令被后端拒绝的原因（如条目校验失败），下一次命令发出时清掉。 */
  problem: string | null;
};

export const EMPTY_PROPOSAL_DRAFT: ProposalDraft = {
  unchecked: [], payloads: {}, secrets: {}, replacing: [], skipped: [], selectedItemId: null, problem: null,
};

type ProposalDraftState = {
  /** sessionId → toolCallId → 草稿。 */
  sessions: Readonly<Record<number, Readonly<Record<string, ProposalDraft>>>>;
};

export const useProposalDraftStore = create<ProposalDraftState>(() => ({ sessions: {} }));

export function useProposalDraft(sessionId: number, toolCallId: string): ProposalDraft {
  return useProposalDraftStore((state) => state.sessions[sessionId]?.[toolCallId] ?? EMPTY_PROPOSAL_DRAFT);
}

export function readProposalDraft(sessionId: number, toolCallId: string): ProposalDraft {
  return useProposalDraftStore.getState().sessions[sessionId]?.[toolCallId] ?? EMPTY_PROPOSAL_DRAFT;
}

function update(sessionId: number, toolCallId: string, change: (draft: ProposalDraft) => ProposalDraft): void {
  useProposalDraftStore.setState((state) => {
    const bucket = state.sessions[sessionId] ?? {};
    return { sessions: { ...state.sessions, [sessionId]: { ...bucket, [toolCallId]: change(bucket[toolCallId] ?? EMPTY_PROPOSAL_DRAFT) } } };
  });
}

function toggled(list: readonly string[], id: string, present: boolean): readonly string[] {
  const without = list.filter((item) => item !== id);
  return present ? [...without, id] : without;
}

export function setItemChecked(sessionId: number, toolCallId: string, itemId: string, checked: boolean): void {
  update(sessionId, toolCallId, (draft) => ({ ...draft, unchecked: toggled(draft.unchecked, itemId, !checked) }));
}

/** 写入条目改过的 payload；改回与原值相同时由调用方传 `null` 撤掉（这一项回到「没改」）。 */
export function setItemPayload(sessionId: number, toolCallId: string, itemId: string, payload: Record<string, unknown> | null): void {
  update(sessionId, toolCallId, (draft) => {
    const payloads = { ...draft.payloads };
    if (payload === null) delete payloads[itemId];
    else payloads[itemId] = payload;
    return { ...draft, payloads };
  });
}

export function setSecretValue(sessionId: number, toolCallId: string, slotId: string, value: string): void {
  update(sessionId, toolCallId, (draft) => ({ ...draft, secrets: { ...draft.secrets, [slotId]: value } }));
}

/** 已有值的槽在「使用已有的值」与「替换」之间切换；回到沿用时丢掉填了一半的新值。 */
export function setSecretReplacing(sessionId: number, toolCallId: string, slotId: string, replacing: boolean): void {
  update(sessionId, toolCallId, (draft) => {
    const secrets = { ...draft.secrets };
    if (!replacing) delete secrets[slotId];
    return { ...draft, secrets, replacing: toggled(draft.replacing, slotId, replacing) };
  });
}

export function markLoginSkipped(sessionId: number, toolCallId: string, itemId: string): void {
  update(sessionId, toolCallId, (draft) => ({ ...draft, skipped: toggled(draft.skipped, itemId, true) }));
}

export function selectProposalItem(sessionId: number, toolCallId: string, itemId: string): void {
  update(sessionId, toolCallId, (draft) => ({ ...draft, selectedItemId: itemId }));
}

export function setProposalProblem(sessionId: number, toolCallId: string, problem: string | null): void {
  update(sessionId, toolCallId, (draft) => draft.problem === problem ? draft : { ...draft, problem });
}

/** 应用已被后端受理：密钥已写进本机，界面上的副本立刻丢掉（其余编辑态留给结局视图对照）。 */
export function forgetProposalSecrets(sessionId: number, toolCallId: string): void {
  update(sessionId, toolCallId, (draft) => ({ ...draft, secrets: {}, replacing: [] }));
}

// Session 删除后它的提议不再显示，草稿（含密钥）随之丢弃。
sessionRemoval.register("proposal-drafts", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useProposalDraftStore.getState().sessions, isGone);
  if (released.length) useProposalDraftStore.setState({ sessions: kept });
  return released;
});
