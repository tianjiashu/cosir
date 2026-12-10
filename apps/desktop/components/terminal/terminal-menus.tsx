import { ChevronDownIcon, HistoryIcon } from "lucide-react";
import { ContextMenu, DropdownMenu } from "radix-ui";
import { useRef, useState, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import type { TerminalSessionEntry } from "@/lib/assistant/contract";
import { copyText } from "@/lib/clipboard";
import { shortcutLabel } from "@/lib/keyboard/shortcuts";
import type { TerminalShell } from "@/lib/terminal/terminal-api";
import { terminalStatusPresentation } from "@/lib/terminal/terminal-sessions";
import { cn } from "@/lib/utils";

import type { TerminalView } from "./terminal-view";

const TERMINAL_MENU_CONTENT_CLASS = cn(MENU_CONTENT_CLASS, "min-w-48 max-w-[calc(100vw-1rem)] text-popover-foreground");
const TERMINAL_MENU_ITEM_CLASS = cn(
  MENU_ITEM_CLASS,
  "flex items-center gap-2 select-none data-[disabled]:pointer-events-none",
);

/** 「+」旁的下拉：选 shell 新建终端（「+」本身直接用默认 shell）。 */
export function TerminalShellMenu({
  shells,
  shellsLoading,
  disabled,
  onCreate,
}: {
  shells: readonly TerminalShell[] | null;
  shellsLoading: boolean;
  disabled: boolean;
  onCreate: (shell: string) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button size="icon-sm" variant="ghost" className="text-muted-foreground -ml-1 size-5 shrink-0" aria-label="选择 shell" title="选择 shell 新建终端" disabled={disabled}>
          <ChevronDownIcon />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="start" className={TERMINAL_MENU_CONTENT_CLASS}>
          {shellsLoading && <DropdownMenu.Item disabled className={TERMINAL_MENU_ITEM_CLASS}>正在读取可用 shell…</DropdownMenu.Item>}
          {shells?.map((shell) => (
            <DropdownMenu.Item
              key={shell.kind}
              className={TERMINAL_MENU_ITEM_CLASS}
              onSelect={() => onCreate(shell.kind)}
              title={shell.integrationSupported ? undefined : "可正常手动使用；Agent 无法填入命令，也无法判断命令何时结束"}
            >
              <span className="flex-1">{shell.label}</span>
              {shell.isDefault && <span className="text-muted-foreground text-2xs">默认</span>}
              {!shell.integrationSupported && <span className="text-muted-foreground text-2xs">Agent 协作受限</span>}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * 已结束会话列表（查看缓冲内的最后画面）。连接状态与重连在面板状态栏就地处理，不放进菜单；
 * 没有已结束会话时按钮禁用而不隐藏，页头右侧按钮位置保持稳定。
 */
export function TerminalEndedMenu({
  ended,
  onOpenEnded,
}: {
  ended: TerminalSessionEntry[];
  onOpenEnded: (terminalSessionId: string) => void;
}) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          size="icon-sm"
          variant="ghost"
          className="text-muted-foreground size-7"
          aria-label={`已结束的终端（${ended.length}）`}
          title={ended.length === 0 ? "没有已结束的终端" : `已结束的终端（${ended.length}）`}
          disabled={ended.length === 0}
        >
          <HistoryIcon />
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" className={TERMINAL_MENU_CONTENT_CLASS}>
          {ended.map((session) => (
            <DropdownMenu.Item key={session.terminalSessionId} className={TERMINAL_MENU_ITEM_CLASS} onSelect={() => onOpenEnded(session.terminalSessionId)}>
              <span className="flex-1 truncate">{session.shellKind}</span>
              <span className="text-muted-foreground text-2xs">
                {terminalStatusPresentation(session.status).label}{session.exitCode !== null ? ` · ${session.exitCode}` : ""}
              </span>
            </DropdownMenu.Item>
          ))}
          <div className="text-muted-foreground px-2 py-1 text-2xs">只能查看缓冲内的最后画面，可能不完整</div>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/**
 * 终端窗格的右键菜单：复制、添加到对话（有选区时）、粘贴、查找、复制全部输出——低频操作的唯一落点，不在页头加按钮。
 * 两个平台行为一致：不采用 Windows Terminal 的「右键即粘贴」，终端里的命令常来自模型，误粘贴即执行的代价更高。
 *
 * 操作对象是打开菜单时的活动会话（`getView`）。选区在打开时读：macOS 上 xterm 先在右键处选中一个词再
 * 弹菜单（与 VS Code 一致）。「添加到对话」交给面板的选区状态（`onQuote`，与浮条、⌘L 同一个动作），不能加时置灰并
 * 写出原因（`quoteUnavailable`）；「复制全部输出」复制当前会话缓冲区里的全部文字（`TerminalView.bufferText`）。
 * 菜单关闭后焦点交回终端；选「查找」「添加到对话」时等菜单关闭后才执行——菜单开着时它的焦点陷阱会把
 * 它们抢到的焦点拉回菜单。前台程序开了鼠标上报（htop、tmux、`mouse=a` 的 vim）时右键归程序，不弹菜单（在右键
 * 那一刻读，模式随程序进出而变）。不做键盘唤起：Shift+F10 与菜单键在终端里属于 shell。
 */
export function TerminalContextMenu({
  getView,
  disabled,
  connected,
  onOpenSearch,
  onQuote,
  quoteUnavailable,
  children,
}: {
  getView: () => TerminalView | undefined;
  /** 没有可见会话（只有占位提示）时不接管右键。 */
  disabled: boolean;
  connected: boolean;
  onOpenSearch: () => void;
  /** 把当前选区加进输入框；返回是否加上了。 */
  onQuote: () => boolean;
  /** 此刻不能添加到对话的原因；能加为 null。 */
  quoteUnavailable: string | null;
  children: ReactNode;
}) {
  const [hasSelection, setHasSelection] = useState(false);
  const searchAfterClose = useRef(false);
  // 「添加到对话」同「查找」等菜单关闭后才执行：菜单开着时它的焦点陷阱会把输入框抢到的焦点拉回菜单。
  const quoteAfterClose = useRef(false);
  const copyAll = () => {
    const text = getView()?.bufferText() ?? "";
    if (!text) return;
    void copyText(text, { success: "已复制全部输出", logEvent: "terminal_copy_all_failed", logData: { length: text.length } });
  };
  return (
    <ContextMenu.Root onOpenChange={(open) => {
      if (open) setHasSelection(getView()?.hasSelection() ?? false);
    }}
    >
      <ContextMenu.Trigger
        asChild
        disabled={disabled}
        // 先于菜单的处理执行：取消默认行为即不打开菜单。
        onContextMenu={(event) => {
          if (getView()?.mouseReporting()) event.preventDefault();
        }}
      >
        {children}
      </ContextMenu.Trigger>
      <ContextMenu.Portal>
        <ContextMenu.Content
          className={TERMINAL_MENU_CONTENT_CLASS}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (searchAfterClose.current) {
              searchAfterClose.current = false;
              onOpenSearch();
            } else if (quoteAfterClose.current) {
              quoteAfterClose.current = false;
              // 加上后焦点归输入框；选区已没了（极少见）时照常还给终端。
              if (!onQuote()) getView()?.focus();
            } else {
              getView()?.focus();
            }
          }}
        >
          <ContextMenu.Item className={TERMINAL_MENU_ITEM_CLASS} disabled={!hasSelection} onSelect={() => void getView()?.copySelection()}>
            <span className="flex-1">复制</span>
            <span className="text-muted-foreground text-2xs">{shortcutLabel("terminalCopy")}</span>
          </ContextMenu.Item>
          {hasSelection && (
            <ContextMenu.Item className={cn(TERMINAL_MENU_ITEM_CLASS, "flex-wrap")} disabled={quoteUnavailable !== null}
              onSelect={() => { quoteAfterClose.current = true; }}>
              <span className="flex-1">添加到对话</span>
              <span className="text-muted-foreground text-2xs">{shortcutLabel("addToChat")}</span>
              {quoteUnavailable !== null && <span className="text-muted-foreground block w-full text-2xs">{quoteUnavailable}</span>}
            </ContextMenu.Item>
          )}
          <ContextMenu.Item className={TERMINAL_MENU_ITEM_CLASS} disabled={!connected} onSelect={() => void getView()?.pasteFromClipboard()}>
            <span className="flex-1">粘贴</span>
            <span className="text-muted-foreground text-2xs">{shortcutLabel("terminalPaste")}</span>
          </ContextMenu.Item>
          <ContextMenu.Item
            className={TERMINAL_MENU_ITEM_CLASS}
            onSelect={() => {
              searchAfterClose.current = true;
            }}
          >
            <span className="flex-1">查找</span>
            <span className="text-muted-foreground text-2xs">{shortcutLabel("terminalSearch")}</span>
          </ContextMenu.Item>
          <ContextMenu.Separator className="bg-border my-1 h-px" />
          <ContextMenu.Item className={TERMINAL_MENU_ITEM_CLASS} onSelect={copyAll}>
            <span className="flex-1">复制全部输出</span>
          </ContextMenu.Item>
        </ContextMenu.Content>
      </ContextMenu.Portal>
    </ContextMenu.Root>
  );
}
