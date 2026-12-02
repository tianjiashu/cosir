import { memo } from "react";
import { useAuiState } from "@assistant-ui/react";
import type { ComponentType } from "react";

import { ConfigurationProposalCard } from "@/components/conversation/tools/configuration-proposal/proposal-card";
import { RenderErrorCard } from "@/components/render-isolation/render-error-card";
import { RenderIsolationBoundary } from "@/components/render-isolation/render-isolation-boundary";
import type { TransportToolCallPart } from "@/lib/assistant/contract";
import type { ArtifactCard, StandaloneArtifactCard, StandaloneArtifactKind } from "@/lib/assistant/turn/turn-layout";
import { ChangesCard } from "./changes-card";

export type ArtifactZoneProps = {
  inherited?: boolean;
  sessionId: number;
  artifacts: readonly ArtifactCard[];
  interactive: boolean;
};

/** 文件汇总直接消费投影里的操作记录，不再订阅 parts 或按下标回查载荷。 */
function ChangesArtifact({ card, sessionId }: { card: Extract<ArtifactCard, { kind: "changes" }>; sessionId: number }) {
  const messageId = useAuiState((state) => state.message.id);
  return <ChangesCard card={card} sessionId={sessionId} messageId={messageId} />;
}

type StandaloneCardProps = { part: TransportToolCallPart; sessionId: number; interactive: boolean; inherited: boolean };

/** 独立产物卡按 `displayData.kind` 登记（不按工具名）；新增一种 kind 时这里必须接上卡片。 */
const STANDALONE_CARDS: Record<StandaloneArtifactKind, ComponentType<StandaloneCardProps>> = {
  "configuration-proposal": ConfigurationProposalCard,
};

/** 卡片直接读布局里的 canonical part（结局字段在 part 上），part 一换布局就给出新卡片。 */
function StandaloneArtifact({ card, sessionId, interactive, inherited }: { inherited?: boolean; card: StandaloneArtifactCard; sessionId: number; interactive: boolean }) {
  const Card = STANDALONE_CARDS[card.kind];
  return <Card part={card.part} sessionId={sessionId} interactive={interactive} inherited={inherited ?? false} />;
}

/** 产物区：本轮改动（聚合）排在前，其余卡片按调用顺序；每张卡各自隔离渲染错误。交付卡不在这里，是回合里的块。 */
export const ArtifactZone = memo(function ArtifactZone({ inherited, sessionId, artifacts, interactive }: ArtifactZoneProps) {
  if (artifacts.length === 0) return null;
  return (
    <div data-slot="artifact-zone" className="flex flex-col gap-2">
      {artifacts.map((card) => (card.kind === "changes" ? (
        <RenderIsolationBoundary
          key="changes"
          scope="part"
          resetKey={`changes:${card.callIndexes.join(",")}`}
          metadata={{ renderer: "changes-card", partIndices: card.callIndexes }}
          fallback={({ onRetry }) => <RenderErrorCard scope="part" label="文件操作记录" onRetry={onRetry} />}
        >
          <ChangesArtifact card={card} sessionId={sessionId} />
        </RenderIsolationBoundary>
      ) : (
        <RenderIsolationBoundary
          key={card.part.toolCallId}
          scope="part"
          resetKey={`artifact:${card.part.toolCallId}`}
          metadata={{ renderer: card.kind, partId: card.part.toolCallId }}
          fallback={({ onRetry }) => <RenderErrorCard scope="tool" label={card.part.toolName} onRetry={onRetry} />}
        >
          <StandaloneArtifact inherited={inherited} card={card} sessionId={sessionId} interactive={interactive} />
        </RenderIsolationBoundary>
      )))}
    </div>
  );
});
