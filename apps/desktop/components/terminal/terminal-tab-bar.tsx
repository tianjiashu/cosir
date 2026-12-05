import { PlusIcon, XIcon } from "lucide-react";

import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { panelTabClass } from "@/components/ui/panel-tokens";
import type { TerminalShell } from "@/lib/terminal/terminal-api";
import { isActiveTerminalSession, terminalStatusPresentation, type TerminalTab } from "@/lib/terminal/terminal-sessions";
import { cn } from "@/lib/utils";

import { TerminalShellMenu } from "./terminal-menus";

/**
 * 终端面板头部左侧：会话标签、「+」（默认 shell 新建）与选 shell 新建的下拉。
 *
 * 标签开头只放一个状态点。
 */
export function TerminalTabBar({
  tabs,
  activeSessionId,
  shells,
  shellsLoading,
  createDisabled,
  onSelect,
  onClose,
  onCreate,
}: {
  tabs: readonly TerminalTab[];
  activeSessionId: string | null;
  shells: readonly TerminalShell[] | null;
  shellsLoading: boolean;
  createDisabled: boolean;
  onSelect: (terminalSessionId: string) => void;
  onClose: (tab: TerminalTab) => void;
  onCreate: (shell: string) => void;
}) {
  const defaultShell = shells?.find((shell) => shell.isDefault)?.kind ?? null;
  return (
    <>
      {/* 横向滚动的容器会裁掉溢出的阴影：四周留 4px（-m-1 p-1 不改变布局），选中标签的浮起阴影才完整。 */}
      <div role="tablist" aria-label="终端会话" className="-m-1 flex min-w-0 items-center gap-1 overflow-x-auto p-1">
        {tabs.map((tab) => (
          <TerminalTabButton
            key={tab.session.terminalSessionId}
            tab={tab}
            active={tab.session.terminalSessionId === activeSessionId}
            showShell={defaultShell !== null && tab.session.shellKind !== defaultShell}
            onSelect={() => onSelect(tab.session.terminalSessionId)}
            onClose={() => onClose(tab)}
          />
        ))}
      </div>
      <TooltipIconButton
        tooltip="新建终端"
        aria-label="新建终端"
        className="text-muted-foreground size-7 shrink-0"
        disabled={createDisabled}
        onClick={() => onCreate("auto")}
      >
        <PlusIcon aria-hidden="true" />
      </TooltipIconButton>
      <TerminalShellMenu shells={shells} shellsLoading={shellsLoading} disabled={createDisabled} onCreate={onCreate} />
    </>
  );
}

function TerminalTabButton({
  tab,
  active,
  showShell,
  onSelect,
  onClose,
}: {
  tab: TerminalTab;
  active: boolean;
  showShell: boolean;
  onSelect: () => void;
  onClose: () => void;
}) {
  const { session } = tab;
  const status = terminalStatusPresentation(session.status);
  return (
    <div className={panelTabClass(active, "max-w-56")} data-terminal-tab={session.terminalSessionId}>
      <button
        type="button"
        role="tab"
        aria-selected={active}
        className="flex min-w-0 items-center gap-1.5 outline-none"
        onClick={onSelect}
        title={`${tab.title} · ${session.shellKind} · ${status.label}`}
      >
        <span className={cn("size-1.5 shrink-0 rounded-full", status.dot)} aria-label={status.label} />
        <span className="truncate">{tab.title}</span>
        {showShell && <span className="text-muted-foreground shrink-0 font-mono text-2xs">{session.shellKind}</span>}
      </button>
      <TooltipIconButton
        tooltip={isActiveTerminalSession(session) ? "关闭终端" : "从标签栏移除"}
        aria-label={`关闭 ${tab.title}`}
        className="size-5 shrink-0 opacity-60 hover:opacity-100"
        onClick={onClose}
      >
        <XIcon aria-hidden="true" />
      </TooltipIconButton>
    </div>
  );
}
