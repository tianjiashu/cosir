import type { TransportToolCallPart } from "../contract";

/** `start_session` 的展示数据（后端 `session-proposal`），形状已由快照校验守住，这里只为类型收窄。 */
export type SessionProposal = {
  title: string;
  message: string;
  context: "fresh" | "fork";
  initiation: "user_asked" | "own_initiative";
  background?: string;
};

/** 回合里的一次提议：调用的位置、canonical part（结局 `proposalOutcome` 在它上面）与解析好的展示数据。 */
export type SessionProposalEntry = { index: number; part: TransportToolCallPart; proposal: SessionProposal };

export const SESSION_PROPOSAL_KIND = "session-proposal";

export function readSessionProposal(data: TransportToolCallPart["displayData"]): SessionProposal | null {
  if (data?.kind !== SESSION_PROPOSAL_KIND) return null;
  if (typeof data.title !== "string" || typeof data.message !== "string") return null;
  if (data.context !== "fresh" && data.context !== "fork") return null;
  if (data.initiation !== "user_asked" && data.initiation !== "own_initiative") return null;
  return {
    title: data.title, message: data.message, context: data.context, initiation: data.initiation,
    background: typeof data.background === "string" ? data.background : undefined,
  };
}

/**
 * 一个回合里成功的提议，按调用顺序合成回复下方的一张卡（同一回复里提了几次就是几行）。不像下一步建议那样只在落定后、
 * 只认最后一次、新消息即过期：提议运行中就该看得到，持续到用户处理（开始、在这里做、不要了）或所在回合被撤回；
 * 每一行的去向来自后端事实（快照的 `lineage.startedSessions` 与 part 的 `proposalOutcome`），这里只收集。失败的调用没有
 * 展示数据，留在过程里的调用行上。上一版的条目在 canonical part 不变时原样沿用，卡片据此不必重渲。
 */
export function collectSessionProposals(
  calls: ReadonlyArray<{ index: number; part: TransportToolCallPart }>,
  previous: readonly SessionProposalEntry[] = [],
): SessionProposalEntry[] {
  const old = new Map(previous.map((entry) => [entry.index, entry]));
  return calls.flatMap(({ index, part }) => {
    const reused = old.get(index);
    if (reused?.part === part) return [reused];
    const proposal = part.status === "completed" ? readSessionProposal(part.displayData) : null;
    return proposal ? [{ index, part, proposal }] : [];
  });
}
