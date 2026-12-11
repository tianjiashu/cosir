import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { SelectionToolbar } from "@/components/text-selection/selection-toolbar";
import { clearDomSelection, settlesSelection, TextSelectionContext, useTextSelection, type SettleEvent, settleHandlers, type SelectionReader } from "@/components/text-selection/use-text-selection";
import { sourceLinesOfRange } from "@/lib/workspace-files/dom-selection-locator";
import { fileSelectionQuote, sourceExcerpt, wholeFileLines } from "@/lib/workspace-files/file-selection-quote";
import { copyText } from "@/lib/clipboard";
import { excerptBlocksIn } from "@/lib/text-selection/excerpt-blocks";
import { plainTextExcerpt, selectionExcerpt } from "@/lib/text-selection/selection-excerpt";
import type { TextSelection } from "@/components/text-viewer/readonly-text-viewer";
import { AddToChatButton } from "./add-to-chat-button";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { FileInfo } from "@/lib/api/workspace-files";
import { useReadingPreference, useReadingStateStore } from "@/lib/files/reading-state-store";
import { useTextPage } from "@/lib/workspace-files/use-text-page";
import { ErrorState, LoadingState } from "@/components/ui/state-panel";
import { Button } from "@/components/ui/button";
import { shortcutLabel, withShortcut } from "@/lib/keyboard/shortcuts";
import { SearchIcon } from "lucide-react";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { ReadingMenuItem, ReadingToolbar, type ReadingNavigation } from "./reading-toolbar";
import { useTextFind } from "./text-find";
import { OutlineButton, revealSourceLine } from "@/components/markdown/outline-button";
import type { TextViewerHandle } from "@/components/text-viewer/readonly-text-viewer";
import { CodePreview } from "./code-preview";
import { MarkdownPreview } from "./markdown-preview";
import { mermaidDocument } from "@/lib/workspace-files/mermaid-document";

/**
 * 文本类文件的阅读器：分段读取（`useTextPage`）、全文件查找与换行，源码用只读编辑器显示。渲染视图（`rendered`）
 * 用同一份文本按类型得出：Markdown 与 Mermaid（包成一个 mermaid 代码块）交给 Markdown 渲染；表格的渲染视图是
 * `TableReader`，不在这里。看渲染还是源码由 `FilePreview` 决定并传入，这里只在点击别的分段的查找结果时把偏好切回源码。
 * 只有 Markdown 有大纲。
 *
 * 正文区（渲染与源码视图，不含查找条）包在对象右键菜单里（`ObjectContextMenu`）：正文里的链接与图片走对象层，
 * 选中的文字走选区层（复制、摘录，后者与浮条同一个动作）。查找条在菜单之外，输入框的右键仍归宿主原生菜单。
 */
export function TextPreview({
  info,
  navigation,
  rendered,
  view,
}: {
  info: FileInfo;
  navigation: ReadingNavigation;
  rendered: boolean;
  view?: ReactNode;
}) {
  // 选区 → 摘录（带文件位置），交给选区浮条与阅读器的 ⌘L（见 `components/text-selection`）。
  const sourceSelection = useRef<TextSelection | null>(null);
  const { source } = navigation;
  const selection = useTextSelection({ workspaceId: source.scope.composerWorkspaceId, source: "file" });
  const { page, position, offset, tail, before, go, setPosition } = useTextPage(source, info);
  const preference = useReadingPreference(source);
  const setPreference = useReadingStateStore((s) => s.preference);
  const wrap = preference?.wrap ?? false;
  const searchTrigger = useRef<HTMLButtonElement>(null);
  const editor = useRef<TextViewerHandle>(null);
  const markdownHost = useRef<HTMLDivElement>(null);
  const { report, bindReader } = selection;
  // 文件变了或换了分段，旧选区作废；批注框开着时原文早已取好，接着写（`report` 不动它）。
  useEffect(() => {
    sourceSelection.current = null;
    report(null);
  }, [report, info.version, offset, tail, before]);
  // 带行号打开（`ReadingPosition.reveal`）：整份加载的文件在源码里选中并居中；分段读取的大文件没有
  // 行号到字节偏移的换算，只停在开头并说明。切到源码视图由 `FilePreview` 负责。
  const reveal = position?.reveal;
  const wholeFile = page.data?.offset === 0 && page.data.next_offset === null;
  const [revealSkipped, setRevealSkipped] = useState(false);
  useEffect(() => {
    if (reveal && page.data && !wholeFile) {
      setRevealSkipped(true);
      setPosition({ reveal: undefined });
    }
  }, [reveal, page.data, wholeFile, setPosition]);
  const find = useTextFind({
    source,
    info,
    rendered,
    wholeFile,
    contentKey: `${rendered}:${info.version}:${page.data?.offset}`,
    editor,
    markdownHost,
    trigger: searchTrigger,
    // 整文件查找的结果在别的分段里：切到源码、从命中处读起（只有分段读取的大文件会走到这里）。
    onJump: (next) => {
      if (rendered) setPreference(source, { view: "source" });
      go(next);
    },
  });
  // 源码视图的选区确定（松开左键或键盘，见 `settlesSelection`；带行号打开时没有事件）时报告：选中的文字包成代码块，位置是行范围。
  const readSource: SelectionReader = () => {
    const value = sourceSelection.current;
    if (!value || !page.data) return undefined;
    const lines = value.startLine !== undefined && value.endLine !== undefined ? { start: value.startLine, end: value.endLine } : null;
    const quote = fileSelectionQuote(source.path, sourceExcerpt(info.path, value.text), wholeFileLines(page.data.offset, lines));
    return quote && {
      quote,
      hasImage: false,
      copy: () => void copyText(value.text, { success: "已复制", logEvent: "selection_copy_failed", logData: { source: "file", length: value.text.length } }),
      anchor: { getBoundingClientRect: () => editor.current?.selectionRect() ?? new DOMRect() },
      range: null,
      clear: clearDomSelection,
    };
  };
  const latestReadSource = useRef(readSource);
  latestReadSource.current = readSource;
  // 渲染视图的选区由 `MarkdownPreview` 自己交出，源码视图的从这里交。
  useEffect(() => (rendered ? undefined : bindReader(() => latestReadSource.current())), [rendered, bindReader]);
  const settleSource = (event?: SettleEvent) => {
    if (rendered || (event && !settlesSelection(event))) return;
    const current = latestReadSource.current();
    if (current) report(current);
  };
  const code = page.data && (
    <CodePreview
      ref={editor}
      key={`${info.path}:${page.data.offset}`}
      text={page.data.text}
      name={info.name}
      onSelection={(value) => {
        // 编辑器选区随拖动连续变化：这里只记下，松开鼠标或键盘时才报告（见下方容器的 `settleHandlers`）。
        sourceSelection.current = value;
        if (!value) selection.report(null);
      }}
      wrap={wrap}
      reveal={wholeFile ? reveal : undefined}
      onRevealed={() => {
        setPosition({ reveal: undefined });
        // 带行号打开（链接、引用）选中的行算用户要看的选区：浮条出现，Cmd+L 直接摘录这几行。
        settleSource();
      }}
      anchor={position?.anchor}
      onAnchorChange={(anchor) => setPosition({ anchor })}
    />
  );
  const markdown = page.data && (
    <MarkdownPreview
      hostRef={markdownHost}
      text={info.kind === "mermaid" ? mermaidDocument(page.data.text) : page.data.text}
      selection={selection}
      resolveSelection={(range, host) =>
        // Mermaid 的渲染结果是一张图，没有与源码行对应的块：只取选中的文字、不给行号。
        info.kind === "markdown"
          ? fileSelectionQuote(source.path, selectionExcerpt(range, excerptBlocksIn(host)), wholeFileLines(page.data.offset, sourceLinesOfRange(range, host)))
          : fileSelectionQuote(source.path, plainTextExcerpt(range.toString()), {})
      }
      source={source}
      anchor={position?.anchor}
      onAnchorChange={(anchor) => setPosition({ anchor })}
    />
  );
  return (
    <TextSelectionContext.Provider value={selection}>
    <div
      className="flex h-full min-h-0 flex-col"
      onKeyDownCapture={(event) => {
        // 弹出层及其仍持有焦点的触发器先处理 Escape，阅读器其它区域保持原有收起查找行为。
        if (event.key === "Escape" && find.open &&
          event.currentTarget.contains(event.target as Node) &&
          !(event.target as HTMLElement).closest('[aria-haspopup][aria-expanded="true"]')) {
          event.preventDefault();
          find.close();
        }
      }}
    >
      <ReadingToolbar navigation={navigation} info={info}
        view={<>
          {view}
          {info.kind === "markdown" && page.data && (
            <OutlineButton
              text={page.data.text}
              partial={!wholeFile}
              onSelect={({ line }) => {
                revealSourceLine(line, rendered, markdownHost.current, editor.current);
                // 编辑器靠选中那一行来标出位置：只是定位，不算用户选中了什么，⌘L 仍是添加整个文件。
                sourceSelection.current = null;
              }}
            />
          )}
        </>}
        actions={<>
          <TooltipIconButton ref={searchTrigger} tooltip={withShortcut("查找文件内容", "findInFile")} aria-label="查找文件内容" className="size-8 shrink-0" aria-expanded={find.open}
            onClick={find.toggle}><SearchIcon /></TooltipIconButton>
          <AddToChatButton source={source} />
        </>}
        options={rendered ? undefined : <>
          <ReadingMenuItem checked={wrap} onClick={() => setPreference(source, { wrap: !wrap })}>自动换行</ReadingMenuItem>
          <ReadingMenuItem shortcut={shortcutLabel("goToLine")} onClick={() => editor.current?.goToLine()}>跳转到行…</ReadingMenuItem>
        </>}
      />
      {/* 查找浮层挂在不随读取状态变化的容器上：换分段时查找条与输入的词都保留。 */}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        {find.overlay}
        {page.error ? (
          <ErrorState
            className="m-4"
            message={userErrorMessage(page.error, "文本读取失败")}
            onRetry={() => void page.refetch()}
          />
        ) : page.isPending ? (
          <LoadingState label="正在读取文件…" />
        ) : (
          // 隔离：查找浮层盖在内容上，Markdown 里表格、图表自带的层级只在区内比较（档位规则见 globals.css）。
          <ObjectContextMenu linkSource="document" surface="file_preview" describe={() => ({ rendered, kind: info.kind })}>
            <div className="isolate min-h-0 min-w-0 flex-1" {...settleHandlers(settleSource)}>
              {rendered ? markdown : code}
            </div>
          </ObjectContextMenu>
        )}
      </div>
      {info.size > 2 * 1024 * 1024 && (
        <div className="flex flex-wrap items-center gap-1 shrink-0 border-t px-2 py-1 text-xs">
          <span>
            分段阅读 · {page.data?.offset ?? offset} / {info.size} 字节
          </span>
          {revealSkipped && (
            <span className="text-muted-foreground">· 大文件不支持按行定位，已打开开头</span>
          )}
          <Button size="sm" variant="ghost" onClick={() => go(0)}>
            开头
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={!page.data?.offset}
            onClick={() =>
              setPosition({
                before: page.data!.offset,
                tail: false,
                anchor: undefined,
              })
            }
          >
            上一段
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={page.data?.next_offset == null}
            onClick={() => go(page.data!.next_offset!)}
          >
            下一段
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setPosition({ tail: true, before: undefined })}>
            末尾
          </Button>
        </div>
      )}
      <SelectionToolbar state={selection} />
    </div>
    </TextSelectionContext.Provider>
  );
}
