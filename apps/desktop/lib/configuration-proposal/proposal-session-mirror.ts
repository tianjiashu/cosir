import { create } from "zustand";

import type { TransportRunLaunch, TransportState, TransportToolCallPart } from "@/lib/assistant/contract";
import { resolveComposerLaunch, sessionLaunchFacts, type ComposerLaunch } from "@/lib/assistant/composer/composer-launch";
import { activeRunLaunch } from "@/lib/assistant/run-launch";
import type { ToolCalls } from "@/lib/assistant/tools/tool-call-index";
import { useModelCatalog } from "@/lib/model/catalog";
import { useModelSelectionStore, type SessionLaunchFacts } from "@/lib/model/model-selection-store";
import { RemovalRegistry, sessionRemoval } from "@/lib/removal/removal-registry";
import { CONFIGURATION_PROPOSAL_KIND } from "./proposal-display";

type ProposalParts = Readonly<Record<string, TransportToolCallPart>>;

/** 一个会话里配置提议要用到的快照事实：已加载窗口里的提议 part，与算发起配置的两项输入。 */
type SessionMirror = {
  parts: ProposalParts;
  runLaunch: TransportRunLaunch | null;
  facts: SessionLaunchFacts;
};

/**
 * 每个 Session 的配置提议镜像：停靠区的「配置变更」审阅在 Assistant runtime 之外，读这里拿到提议内容与结局
 * （`configurationOutcome`），与对话卡读同一个 canonical part，不另存展示数据；应用与完成要带「这次发送用的发起配置」，
 * 卡片与审阅都经 {@link useProposalLaunch} 按同一套回落链算（与输入框同源，见 `composer-launch`）。
 *
 * 与后台任务镜像同一时机：会话的 Assistant 每次提交 state 时写入，离开会话页时置回 null（审阅读到 null 当作正在载入），
 * 会话删除后整桶释放；置回 null 不新建键，否则已释放的会话会因为随后卸载的会话页留下一个空键。
 * 它不是事实源：不改 part，命令发出后等快照回推。
 */
type ProposalMirrorStore = {
  sessions: Record<number, SessionMirror | null>;
  sync: (sessionId: number, state: TransportState | null, toolCalls: ToolCalls | null) => void;
};

export const useProposalMirrorStore = create<ProposalMirrorStore>()((set) => ({
  sessions: {},
  sync: (sessionId, state, toolCalls) => set((current) => {
    if ((state === null || toolCalls === null) && !(sessionId in current.sessions)) return current;
    const previous = current.sessions[sessionId] ?? null;
    const next = state === null || toolCalls === null ? null : mirror(state, toolCalls, previous);
    if (next === previous) return current;
    return { sessions: { ...current.sessions, [sessionId]: next } };
  }),
}));

sessionRemoval.register("proposal-mirror", (isGone) => {
  const { kept, released } = RemovalRegistry.partition(useProposalMirrorStore.getState().sessions, isGone);
  if (released.length) useProposalMirrorStore.setState({ sessions: kept });
  return released;
});

export function useProposalPart(sessionId: number, toolCallId: string): TransportToolCallPart | null {
  return useProposalMirrorStore((state) => state.sessions[sessionId]?.parts[toolCallId] ?? null);
}

/**
 * 应用、完成提议用的发起配置：与输入框同一条回落链（活动 Run 期间用它冻结的配置）。会话页还没提交过快照时按「模型加载中」不可用。
 */
export function useProposalLaunch(sessionId: number, workspaceId: number): ComposerLaunch {
  const catalog = useModelCatalog();
  const sessions = useModelSelectionStore((store) => store.sessions);
  const workspaces = useModelSelectionStore((store) => store.workspaces);
  const mirrored = useProposalMirrorStore((state) => state.sessions[sessionId] ?? null);
  if (mirrored === null) return { selection: null, locked: false, blocker: "catalog_loading" };
  return resolveComposerLaunch({
    catalog,
    selections: { sessions, workspaces },
    scope: { sessionId, workspaceId },
    runLaunch: mirrored.runLaunch,
    facts: mirrored.facts,
  });
}

/** 未变的部分沿用上一份：正文帧不通知卡片与审阅。 */
function mirror(state: TransportState, toolCalls: ToolCalls, previous: SessionMirror | null): SessionMirror {
  const found: Record<string, TransportToolCallPart> = {};
  for (const [id, part] of toolCalls) if (part.displayData?.kind === CONFIGURATION_PROPOSAL_KIND) found[id] = part;
  const keys = Object.keys(found);
  const parts = previous !== null && keys.length === Object.keys(previous.parts).length && keys.every((key) => previous.parts[key] === found[key])
    ? previous.parts : found;
  const runLaunch = activeRunLaunch(state);
  const facts = sessionLaunchFacts(state);
  if (previous !== null && previous.parts === parts && previous.runLaunch === runLaunch
    && previous.facts.lastLaunch === facts.lastLaunch && previous.facts.inheritedLaunch === facts.inheritedLaunch) return previous;
  return { parts, runLaunch, facts };
}
