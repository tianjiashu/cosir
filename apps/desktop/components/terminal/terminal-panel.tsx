import { useQuery } from "@tanstack/react-query";
import { Maximize2Icon, Minimize2Icon, XIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { Button } from "@/components/ui/button";
import { PANEL_HEADER_CLASS } from "@/components/ui/panel-tokens";
import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { useOpenLink } from "@/components/links/use-open-link";
import { queryKeys } from "@/lib/query/query-keys";
import { listTerminalShells } from "@/lib/terminal/terminal-api";
import { terminalNoticeClass, terminalPaneStatus } from "@/lib/terminal/terminal-pane-status";
import {
  endedTerminalSessions,
  isActiveTerminalSession,
  mountedTerminalSessionIds,
  terminalTabs,
} from "@/lib/terminal/terminal-sessions";
import { TERMINAL_PANEL_HEIGHT } from "@/lib/layout/preferences";
import { selectTerminalSession, useTerminalPanelStore } from "@/lib/terminal/terminal-panel-store";
import { cn } from "@/lib/utils";

import { TerminalContextMenu, TerminalEndedMenu } from "./terminal-menus";
import { FindBar } from "@/components/ui/find-bar";
import { SelectionToolbar } from "@/components/text-selection/selection-toolbar";
import { TerminalSessionPane } from "./terminal-session-pane";
import { TerminalTabBar } from "./terminal-tab-bar";
import type { TerminalView, TerminalViewRuntime } from "./terminal-view";
import { TerminalPanelSlot } from "./terminal-panel-slot";
import { useTerminalPanelHeight } from "./use-terminal-panel-height";
import { useXtermSelection } from "@/components/text-selection/use-xterm-selection";
import { useTerminalSessionActions } from "./use-terminal-session-actions";

/**
 * Session 级底部终端面板：会话标签栏（含「+」与选 shell 下拉）、已结束会话菜单、展开、关闭（只收起，
 * 不结束会话），以及页头短提示与页头下方的常驻状态栏（规则见 `terminal-pane-status`）。本组件只做装配：标签栏与菜单、新建 / 关闭、面板高度各在同目录
 * 的组件与 hook 里。
 *
 * 会话列表只读 snapshot 镜像（`useTerminalPanelStore`），新建 / 关闭经 HTTP 后等 snapshot 回推；
 * 每个会话的 xterm + WS 由 `TerminalSessionPane` 承载，挂载 / 释放规则见 `mountedTerminalSessionIds`
 * （活跃会话常驻、面板收起只隐藏；已结束会话只在查看时存在）。窗格卸载即销毁 xterm 与 WS，并删掉
 * 该会话的运行期状态。首次打开面板之前什么都不挂载。
 *
 * 选中终端里的文字出选区浮条（复制、摘录 ⌘L，摘录出处为终端，见 `useXtermSelection`），右键菜单里也有同一个
 * 「摘录」；选区只跟随可见会话，切走或收起面板即放弃。
 */
export function TerminalPanel({ sessionId }: { sessionId: number }) {
  const state = useTerminalPanelStore(selectTerminalSession(sessionId));
  const { sessions, open, activeSessionId, focusPending, autoCreate } = state;
  const bridge = useAddToConversation();
  const [everOpened, setEverOpened] = useState(open);
  const [mounted, setMounted] = useState<readonly string[]>([]);
  const [runtimes, setRuntimes] = useState<Record<string, TerminalViewRuntime>>({});
  // 搜索只属于打开它时可见的那个会话；切走、收起面板即关闭（见下方渲染期收敛）。
  const [searchSessionId, setSearchSessionId] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<{ index: number; count: number } | null>(null);
  // 每次「打开查找」递增：查找条已开着时再按查找键（`terminalSearch`，或右键「查找」）也把焦点拉回输入框。
  const [searchFocusKey, setSearchFocusKey] = useState(0);
  const viewsRef = useRef(new Map<string, TerminalView>());
  const sectionRef = useRef<HTMLElement | null>(null);
  const { panelHeight, maxPanelHeight, expanded, toggleExpanded, resizePanel } = useTerminalPanelHeight();

  useEffect(() => {
    if (open) setEverOpened(true);
  }, [open]);

  useEffect(() => {
    setMounted((current) => mountedTerminalSessionIds(current, sessions ?? [], activeSessionId, open));
  }, [activeSessionId, open, sessions]);

  // 收起面板时焦点若还在隐藏的终端里，交还给页面，避免按键继续进入看不见的终端。
  useEffect(() => {
    if (open) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && sectionRef.current?.contains(active)) active.blur();
  }, [open]);

  const tabs = useMemo(() => terminalTabs(sessions ?? [], activeSessionId), [activeSessionId, sessions]);
  const { creating, notice, createSession, closeTab } = useTerminalSessionActions(sessionId, sessions);

  // 打开面板时没有活跃会话：等会话列表已知后自动新建一个默认 shell 终端（只在打开那一刻判定）。
  useEffect(() => {
    if (!open || !autoCreate || sessions === null) return;
    useTerminalPanelStore.getState().consumeAutoCreate(sessionId);
    if (!sessions.some(isActiveTerminalSession)) void createSession("auto");
  }, [autoCreate, createSession, open, sessions, sessionId]);

  const ended = useMemo(() => endedTerminalSessions(sessions ?? []), [sessions]);
  const activeSession = sessions?.find((session) => session.terminalSessionId === activeSessionId) ?? null;
  const activeRuntime = activeSessionId ? runtimes[activeSessionId] : undefined;

  const shellsQuery = useQuery({
    queryKey: queryKeys.terminalShells(),
    queryFn: ({ signal }) => listTerminalShells({ signal }),
    enabled: everOpened,
    staleTime: 60_000,
  });

  // 窗格卸载（会话结束后不再查看、从 snapshot 消失）时同步删掉它的运行期状态，不留孤儿条目。
  const registerView = useCallback((terminalSessionId: string, view: TerminalView | null) => {
    if (view) {
      viewsRef.current.set(terminalSessionId, view);
      return;
    }
    viewsRef.current.delete(terminalSessionId);
    setRuntimes((current) => {
      if (!(terminalSessionId in current)) return current;
      const next = { ...current };
      delete next[terminalSessionId];
      return next;
    });
  }, []);
  const handleRuntime = useCallback((terminalSessionId: string, runtime: TerminalViewRuntime) => {
    setRuntimes((current) => ({ ...current, [terminalSessionId]: runtime }));
  }, []);
  const handleSearchResults = useCallback((terminalSessionId: string, result: { index: number; count: number }) => {
    if (terminalSessionId === useTerminalPanelStore.getState().bySession[sessionId]?.activeSessionId) setSearchResult(result);
  }, [sessionId]);
  const openSearch = useCallback(() => {
    const terminalSessionId = useTerminalPanelStore.getState().bySession[sessionId]?.activeSessionId ?? null;
    // 已为同一会话打开时只重新聚焦：清掉结果而保留输入框里的词，摘要会误显示「无结果」。
    if (terminalSessionId !== searchSessionId) {
      setSearchSessionId(terminalSessionId);
      setSearchResult(null);
    }
    setSearchFocusKey((key) => key + 1);
  }, [searchSessionId, sessionId]);
  const closeSearch = useCallback(() => {
    setSearchSessionId(null);
    setSearchResult(null);
    if (activeSessionId) {
      viewsRef.current.get(activeSessionId)?.clearSearch();
      viewsRef.current.get(activeSessionId)?.focus();
    }
  }, [activeSessionId]);
  const links = useOpenLink("terminal", sessionId);
  // 读最新的活动会话（不随渲染闭包过期）：选区在下一轮任务里读，菜单在打开时读。
  const getActiveView = useCallback(() => {
    const id = useTerminalPanelStore.getState().bySession[sessionId]?.activeSessionId;
    return id ? viewsRef.current.get(id) : undefined;
  }, [sessionId]);
  const terminalSelection = useXtermSelection(getActiveView, `${open}:${activeSessionId}`);
  const { capture: captureSelection, startAnnotation } = terminalSelection.selection;
  const quoteFromMenu = useCallback(() => captureSelection() && startAnnotation(), [captureSelection, startAnnotation]);
  const consumeFocus = useCallback(() => useTerminalPanelStore.getState().consumeFocus(sessionId), [sessionId]);

  const selectSession = (terminalSessionId: string) => {
    useTerminalPanelStore.getState().select(sessionId, terminalSessionId);
  };

  // 切换会话的路径有多条（点标签、卡片跳转、关闭后选相邻、snapshot 回落），不逐条关搜索，
  // 而在渲染期统一收敛：搜索所属会话不再可见就关闭。旧会话的高亮由窗格隐藏时清除。
  const searchOpen = open && searchSessionId !== null && searchSessionId === activeSessionId;
  if (searchSessionId !== null && !searchOpen) {
    setSearchSessionId(null);
    setSearchResult(null);
  }

  if (!everOpened) return null;

  const activeView = activeSessionId ? viewsRef.current.get(activeSessionId) : undefined;
  const paneStatus = terminalPaneStatus(activeSession, activeRuntime?.connection);
  // 面板命令（新建 / 关闭失败）优先于会话视图的短提示：前者是用户刚做的操作。
  const headerNotice = notice ?? activeRuntime?.notice ?? null;
  const showPlaceholder = tabs.length === 0;

  return (
    <div className={open ? "contents" : "hidden"} data-terminal-panel={open ? "open" : "closed"}>
      <TerminalPanelSlot height={panelHeight} minHeight={TERMINAL_PANEL_HEIGHT.min} maxHeight={maxPanelHeight} onHeightChange={resizePanel}>
        <section
          ref={sectionRef}
          style={{ height: panelHeight }}
          className="bg-terminal-pane panel-card flex w-full flex-col"
          aria-label="终端面板"
        >
          <header className={cn(PANEL_HEADER_CLASS, "gap-1 pl-2")}>
            <TerminalTabBar
              tabs={tabs}
              activeSessionId={activeSessionId}
              shells={shellsQuery.data?.shells ?? null}
              shellsLoading={shellsQuery.isLoading}
              createDisabled={creating || sessions === null}
              onSelect={selectSession}
              onClose={(tab) => void closeTab(tab)}
              onCreate={(shell) => void createSession(shell)}
            />
            <div className="ml-auto flex min-w-0 items-center gap-1">
              {headerNotice && (
                <span role="status" className={cn("truncate text-2xs", terminalNoticeClass(headerNotice.tone))}>
                  {headerNotice.text}
                </span>
              )}
              <TerminalEndedMenu ended={ended} onOpenEnded={selectSession} />
              <TooltipIconButton
                tooltip={expanded ? "还原高度" : "展开终端"}
                className="text-muted-foreground size-7"
                onClick={toggleExpanded}
                aria-label={expanded ? "还原终端面板高度" : "展开终端面板"}
              >
                {expanded ? <Minimize2Icon aria-hidden="true" /> : <Maximize2Icon aria-hidden="true" />}
              </TooltipIconButton>
              <TooltipIconButton
                tooltip="收起面板（会话保持运行）"
                className="text-muted-foreground size-7"
                onClick={() => useTerminalPanelStore.getState().setOpen(sessionId, false)}
                aria-label="关闭终端面板"
              >
                <XIcon aria-hidden="true" />
              </TooltipIconButton>
            </div>
          </header>
          {paneStatus && (
            <div
              role="status"
              className={cn("mx-2 mb-1 flex items-center gap-2 rounded-md bg-muted px-3 py-1 text-2xs", terminalNoticeClass(paneStatus.tone))}
              data-testid="terminal-status"
            >
              <span className="min-w-0 flex-1 truncate">{paneStatus.text}</span>
              {paneStatus.action === "reconnect" && activeView && (
                <Button type="button" size="sm" variant="secondary" className="h-5 shrink-0 px-2 text-2xs" onClick={() => activeView.reconnect()}>
                  重新连接
                </Button>
              )}
              {paneStatus.action === "create" && (
                <Button type="button" size="sm" variant="secondary" className="h-5 shrink-0 px-2 text-2xs" disabled={creating} onClick={() => void createSession("auto")}>
                  新建终端
                </Button>
              )}
            </div>
          )}
          <div className="relative min-h-0 flex-1">
            <TerminalContextMenu
              getView={getActiveView}
              disabled={activeView === undefined}
              connected={activeRuntime?.connection === "connected"}
              onOpenSearch={openSearch}
              onQuote={quoteFromMenu}
              canQuote={terminalSelection.selection.canQuoteNow}
            >
              {/* 隔离：xterm 自带正层级（滚动条 11），不隔离会压过盖在上面的查找浮层（档位规则见 globals.css）。 */}
              <div className="absolute inset-0 isolate" data-testid="terminal-panes" {...terminalSelection.handlers}>
                {mounted.map((terminalSessionId) => (
                  <TerminalSessionPane
                    key={terminalSessionId}
                    sessionId={sessionId}
                    terminalSessionId={terminalSessionId}
                    visible={open && terminalSessionId === activeSessionId}
                    focusPending={focusPending}
                    onFocused={consumeFocus}
                    workspaceRoot={bridge?.workspaceRoot || undefined}
                    onRuntime={handleRuntime}
                    onSearchResults={handleSearchResults}
                    onOpenSearch={openSearch}
                    onOpenLink={links.open}
                    knownMissing={links.knownMissing}
                    registerView={registerView}
                  />
                ))}
              </div>
            </TerminalContextMenu>
            {showPlaceholder && (
              <div className="text-muted-foreground flex h-full items-center justify-center text-xs">
                {creating || sessions === null ? "正在新建终端…" : "没有运行中的终端，点击「+」新建"}
              </div>
            )}
            {searchOpen && activeView && (
              <FindBar
                label="在终端中搜索"
                className="absolute top-2 right-4 z-raised"
                result={searchResult}
                focusKey={searchFocusKey}
                onSearch={(term, direction) => activeView.search(term, direction)}
                onClose={closeSearch}
              />
            )}
          </div>
          <SelectionToolbar state={terminalSelection.selection} />
        </section>
      </TerminalPanelSlot>
    </div>
  );
}
