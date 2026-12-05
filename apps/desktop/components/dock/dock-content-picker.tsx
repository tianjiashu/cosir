import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { shortcutLabel } from "@/lib/keyboard/shortcuts";
import { DOCK_CONTENT_CATALOG } from "./dock-content-catalog";
import { DOCK_PICKER_ROW_CLASS } from "./dock-tokens";

/**
 * 空选择页：会话还没有标签、或标签都关了时显示。一列居中、略偏下（对照 Claude 桌面版）；不可用的条目置灰并
 * 说明原因，而不是消失，免得用户以为功能没了。
 */
export function DockContentPicker({ sessionId }: { sessionId: number }) {
  return (
    <div data-slot="dock-content-picker" className="flex h-full flex-col items-center overflow-y-auto pt-[min(42vh,22rem)] pb-8">
      <div className="flex w-72 flex-col">
        {DOCK_CONTENT_CATALOG.map((entry) => {
          const reason = entry.unavailable();
          const Icon = entry.icon;
          const row = (
            <button
              type="button"
              disabled={reason !== null}
              onClick={() => entry.open(sessionId)}
              className={DOCK_PICKER_ROW_CLASS}
            >
              <Icon className="size-[18px] shrink-0" aria-hidden="true" />
              <span className="flex-1">{entry.label}</span>
              {entry.shortcut && <span aria-hidden="true" className="text-muted-foreground text-xs">{shortcutLabel(entry.shortcut)}</span>}
            </button>
          );
          return reason === null ? <div key={entry.id}>{row}</div> : (
            <Tooltip key={entry.id}>
              <TooltipTrigger render={<div />}>{row}</TooltipTrigger>
              <TooltipContent side="left">{reason}</TooltipContent>
            </Tooltip>
          );
        })}
      </div>
    </div>
  );
}
