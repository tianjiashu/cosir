import type { BackgroundTaskEntry, TransportActivity, TransportOutcome } from "@/lib/assistant/contract";
import { projectTurn, type TurnFooterSection, type TurnLayout, type TurnPhase } from "@/lib/assistant/turn/turn-layout";
import { activity } from "../unit/transport-fixtures";
import { composeMessage, type FixturePart } from "./compose-reply.mjs";

/**
 * 由 parts 直接得到回合布局：编排清单由夹具补（与后端同一规则，见 `compose-reply.mjs`），再走生产的投影。
 *
 * `phase` 是没给 `live` 时的简写：只表示这条回复在不在推进。用例没给当前活动，就不关心「思考中」那一行，把它补出来的
 * 空段去掉。
 */
export function layoutOf(
  parts: readonly FixturePart[],
  phase: TurnPhase,
  outcome: TransportOutcome | null = null,
  previous: TurnLayout | null = null,
  live: TransportActivity | null = null,
  background: readonly BackgroundTaskEntry[] = [],
  approvals?: ReadonlySet<string>,
): TurnLayout {
  const current = live ?? (phase === "settled" ? null : activity(1, phase));
  const message = composeMessage({ id: "assistant-turn-1", role: "assistant", parts: [...parts], turn: 1, inherited: false, outcome, origin: null, clientMessageId: null }, current);
  const layout = projectTurn({ message, outcome, activity: current, background, approvals }, previous);
  return live ? layout : { ...layout, blocks: layout.blocks.filter((block) => block.kind !== "activity" || block.calls.length > 0) };
}

/** 取一种末尾区段；没有时为 undefined。 */
export function footerOf<Kind extends TurnFooterSection["kind"]>(layout: TurnLayout, kind: Kind): Extract<TurnFooterSection, { kind: Kind }> | undefined {
  return layout.footer.find((section): section is Extract<TurnFooterSection, { kind: Kind }> => section.kind === kind);
}
