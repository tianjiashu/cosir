import { ChevronLeftIcon } from "lucide-react";

import { SessionStopButton } from "@/components/background-tasks/board-row";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { boardOwnsSession, sessionBoardStatus, useBoardItems } from "@/lib/background-tasks/board-items";
import type { BoardFocus } from "@/lib/background-tasks/board-view-store";
import { useSessionStatus } from "@/lib/session-status/session-status-store";

import { BoardSessionThread } from "./board-session-thread";

/**
 * 看板里的子会话详情（对齐 Claude Code 进入子 Agent）：返回行「‹ 名字」，右端是归属说明与停止，下面是它的只读过程，
 * 任务说明是过程里第一条（用户气泡，不标是谁写的，见 `InputOriginLine`）。看的可以是任意委派会话：子会话里再打开孙会话时替换这里，返回回到列表。
 * 停止只给看板所属会话管得着的（`boardOwnsSession`）且它自己的 Run 在跑时：分叉里继承来的子 Agent、读取或来信打开的
 * 会话都属于别的会话，从这里只能看，返回行注明。
 */
export function BoardChildSession({ ownerSessionId, workspaceId, focus, onBack }: {
  ownerSessionId: number;
  workspaceId: number;
  focus: BoardFocus;
  onBack: () => void;
}) {
  const owned = boardOwnsSession(useBoardItems(ownerSessionId), focus.sessionId);
  const running = sessionBoardStatus(useSessionStatus(focus.sessionId)?.executionStatus) === "running";
  return (
    <BoardSessionThread sessionId={focus.sessionId} sessionName={focus.title} workspaceId={workspaceId} onLeave={onBack} header={(
      <div data-slot="board-child-header" className="flex h-11 shrink-0 items-center gap-2 px-3">
        <TooltipIconButton tooltip="返回后台任务" className="size-7" onClick={onBack}>
          <ChevronLeftIcon aria-hidden="true" />
        </TooltipIconButton>
        <span className="min-w-0 truncate text-sm" title={focus.title}>{focus.title}</span>
        <span className="flex-1" aria-hidden="true" />
        {!owned && <span data-slot="board-child-readonly" className="text-muted-foreground shrink-0 text-xs">只读 · 属于其他会话</span>}
        {owned && running && <SessionStopButton sessionId={focus.sessionId} />}
      </div>
    )} />
  );
}
