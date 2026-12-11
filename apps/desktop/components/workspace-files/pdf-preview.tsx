import { userErrorMessage } from "@/lib/errors/user-error-message";
import { useCallback, useEffect, useRef, useState } from "react";
import * as pdfjs from "pdfjs-dist";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
  SearchIcon,
} from "lucide-react";
import {
  EventBus,
  PDFViewer,
  PDFLinkService,
  PDFFindController,
} from "pdfjs-dist/web/pdf_viewer.mjs";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import "pdfjs-dist/web/pdf_viewer.css";
import type { FileInfo } from "@/lib/api/workspace-files";
import { pdfResource } from "@/lib/workspace-files/resources";
import { ErrorState } from "@/components/ui/state-panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { SelectionToolbar } from "@/components/text-selection/selection-toolbar";
import { TextSelectionContext, useDomSelectionSource, useTextSelection } from "@/components/text-selection/use-text-selection";
import { pdfPageOfRange } from "@/lib/workspace-files/dom-selection-locator";
import { fileSelectionQuote } from "@/lib/workspace-files/file-selection-quote";
import { plainTextExcerpt } from "@/lib/text-selection/selection-excerpt";
import { useReadingPosition, useReadingStateStore } from "@/lib/files/reading-state-store";
import { AddToChatButton } from "./add-to-chat-button";
import { useBackendRuntime } from "@/lib/backend/use-backend-runtime";
import { useReadingCommand } from "@/lib/workspace-files/reading-commands";
import { ReadingMenuItem, ReadingToolbar, type ReadingNavigation } from "./reading-toolbar";
import { withShortcut } from "@/lib/keyboard/shortcuts";
import { FindBar } from "@/components/ui/find-bar";
import type { FindDirection, FindResult } from "@/lib/find/next-match";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * PDF.js viewer 负责页面回收、文本层与查找；销毁 loadingSession 同时终止 range 请求及 worker。
 * 翻页与查找入口放进共用工具栏；查找沿用 PDF.js 的查找控制器（逐页文本层高亮），查找条是应用共用的
 * `FindBar`，命中位置来自控制器的 `updatefindmatchescount` 事件。
 */
export default function PdfPreview({
  info,
  navigation,
  onUnviewable,
}: {
  info: FileInfo;
  navigation: ReadingNavigation;
  /** 内容不是有效 PDF 时上报；读取失败（网络、版本过期）仍在这里显示可重试的错误。 */
  onUnviewable: (reason: string) => void;
}) {
  const { source } = navigation;
  const backend = useBackendRuntime();
  const container = useRef<HTMLDivElement>(null);
  const viewerElement = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<PDFViewer | null>(null);
  const busRef = useRef<EventBus | null>(null);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(0);
  const [error, setError] = useState("");
  // 文本层里选中的文字是摘录，位置是起点所在页；选区来源要元素本身，`container` 这个 ref 仍交给 pdf.js。
  const selection = useTextSelection({ workspaceId: source.scope.composerWorkspaceId, source: "file" });
  const [containerElement, setContainerElement] = useState<HTMLDivElement | null>(null);
  const attachContainer = useCallback((node: HTMLDivElement | null) => {
    container.current = node;
    setContainerElement(node);
  }, []);
  const resolveSelection = useCallback((range: Range) => {
    const page = containerElement && pdfPageOfRange(range, containerElement);
    return fileSelectionQuote(source.path, plainTextExcerpt(range.toString()), page ? { page: String(page) } : {});
  }, [containerElement, source]);
  useDomSelectionSource(containerElement, selection, resolveSelection);
  // 引用带页码打开时跳到该页；跳完清除，之后照常按滚动位置恢复。
  const revealPage = useReadingPosition(source)?.revealPage;
  useEffect(() => {
    if (revealPage === undefined) return;
    const viewer = viewerRef.current;
    if (!viewer || !pages) return;
    viewer.currentPageNumber = Math.min(Math.max(revealPage, 1), pages);
    useReadingStateStore.getState().position(source, { revealPage: undefined });
  }, [revealPage, pages, source]);
  // 文件变了，旧选区作废；批注框开着时原文早已取好，接着写（`report` 不动它）。
  const reportSelection = selection.report;
  useEffect(() => reportSelection(null), [reportSelection, info.path, info.version]);
  const [showSearch, setShowSearch] = useState(false);
  const [focusKey, setFocusKey] = useState(0);
  const [findResult, setFindResult] = useState<FindResult | null>(null);
  const lastQuery = useRef("");
  const searchTrigger = useRef<HTMLButtonElement>(null);
  useReadingCommand("find", () => {
    setShowSearch(true);
    setFocusKey((key) => key + 1);
  });
  useReadingCommand("findNext", () => {
    if (showSearch && lastQuery.current) find(lastQuery.current, "next");
  });
  useReadingCommand("findPrevious", () => {
    if (showSearch && lastQuery.current) find(lastQuery.current, "previous");
  });
  const closeSearch = () => {
    busRef.current?.dispatch("findbarclose", { source: null });
    lastQuery.current = "";
    setFindResult(null);
    setShowSearch(false);
    searchTrigger.current?.focus();
  };
  const [password, setPassword] = useState("");
  const [passwordRequired, setPasswordRequired] = useState(false);
  const passwordCallback = useRef<((password: string) => void) | null>(null);
  useEffect(() => {
    if (!container.current || !viewerElement.current) return;
    let disposed = false;
    setError("");
    setPages(0);
    setPage(1);
    setPasswordRequired(false);
    setPassword("");
    passwordCallback.current = null;
    const eventBus = new EventBus();
    const linkService = new PDFLinkService({ eventBus });
    const findController = new PDFFindController({ eventBus, linkService });
    const viewer = new PDFViewer({
      container: container.current,
      viewer: viewerElement.current,
      eventBus,
      linkService,
      findController,
    });
    viewerRef.current = viewer;
    busRef.current = eventBus;
    linkService.setViewer(viewer);
    // 按宽度适配只在容器有宽度时做：隐藏（右侧面板切走、收起）时宽为 0，pdf.js 会算出负比例；重新显示时
    // ResizeObserver 再触发一次，那时补上。
    const host = container.current;
    const fitWidth = () => {
      if (viewer.pagesCount && host.clientWidth > 0) viewer.currentScaleValue = "page-width";
    };
    eventBus.on("pagesinit", fitWidth);
    eventBus.on("pagechanging", (event: { pageNumber: number }) =>
      setPage(event.pageNumber),
    );
    const onMatches = ({ matchesCount }: { matchesCount: { current: number; total: number } }) =>
      setFindResult({ index: matchesCount.current - 1, count: matchesCount.total });
    eventBus.on("updatefindmatchescount", onMatches);
    eventBus.on("updatefindcontrolstate", onMatches);
    const assets = `${import.meta.env.BASE_URL}pdf-assets/`;
    const loading = pdfjs.getDocument({
      ...pdfResource(source, info),
      cMapUrl: `${assets}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${assets}standard_fonts/`,
      wasmUrl: `${assets}wasm/`,
      disableAutoFetch: true,
      disableStream: true,
    });
    loading.onPassword = (callback: (password: string) => void) => {
      passwordCallback.current = callback;
      setPasswordRequired(true);
    };
    void loading.promise
      .then((document) => {
        if (disposed) return;
        viewer.setDocument(document);
        linkService.setDocument(document);
        setPages(document.numPages);
      })
      .catch((cause) => {
        if (disposed) return;
        if (cause instanceof pdfjs.InvalidPDFException) onUnviewable("PDF 内容已损坏，无法显示");
        else setError(userErrorMessage(cause, "PDF 无法读取"));
      });
    const resize = new ResizeObserver(fitWidth);
    resize.observe(host);
    return () => {
      disposed = true;
      passwordCallback.current = null;
      resize.disconnect();
      viewer.setDocument(null);
      linkService.setDocument(null);
      void loading.destroy();
      viewerRef.current = null;
      busRef.current = null;
    };
  }, [source, info.version, backend, onUnviewable]);
  // 换了词是一次新查找（type ""），同一个词是「再找一处」（type "again"）。
  const find = (query: string, direction: FindDirection) => {
    const again = query === lastQuery.current;
    lastQuery.current = query;
    if (!query) setFindResult(null);
    busRef.current?.dispatch("find", {
      type: again ? "again" : "",
      query,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious: direction === "previous",
    });
  };
  return (
    <TextSelectionContext.Provider value={selection}>
    <div className="flex h-full min-h-0 flex-col">
      <ReadingToolbar navigation={navigation} info={info}
        actions={<>
          <TooltipIconButton tooltip="上一页" aria-label="上一页" className="size-8 shrink-0"
            disabled={page <= 1} onClick={() => viewerRef.current?.previousPage()}>
            <ChevronLeftIcon />
          </TooltipIconButton>
          <span className="tabular-nums">{page} / {pages || "…"}</span>
          <TooltipIconButton tooltip="下一页" aria-label="下一页" className="size-8 shrink-0"
            disabled={page >= pages} onClick={() => viewerRef.current?.nextPage()}>
            <ChevronRightIcon />
          </TooltipIconButton>
          <TooltipIconButton ref={searchTrigger} tooltip={withShortcut("查找 PDF 内容", "findInFile")} aria-label="查找 PDF 内容" className="size-8 shrink-0"
            aria-expanded={showSearch} onClick={() => showSearch ? closeSearch() : setShowSearch(true)}>
            <SearchIcon />
          </TooltipIconButton>
          <AddToChatButton source={source} />
        </>}
        // 页面默认随面板宽度适配，缩放是少用操作，放进「更多」让窄面板的工具栏保持一行。
        options={<>
          <ReadingMenuItem keepOpen onClick={() => viewerRef.current?.decreaseScale()}>缩小</ReadingMenuItem>
          <ReadingMenuItem keepOpen onClick={() => viewerRef.current?.increaseScale()}>放大</ReadingMenuItem>
        </>}
      />
      {passwordRequired && (
        <form
          className="flex gap-2 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            passwordCallback.current?.(password);
            setPasswordRequired(false);
            setPassword("");
          }}
        >
          <Input
            type="password"
            aria-label="PDF 密码"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            className="h-8 max-w-60"
          />
          <Button size="sm" type="submit">
            打开 PDF
          </Button>
        </form>
      )}
      {error && (
        <ErrorState className="m-3" message={error} />
      )}
      <div className="relative min-h-0 flex-1">
        {showSearch && (
          <FindBar label="在 PDF 中查找" className="absolute top-2 right-4 z-raised" result={findResult}
            onSearch={find} onClose={closeSearch} focusKey={focusKey} />
        )}
        {/* 隔离：pdf.js 的页面层自带层级（文本层、批注层），只在区内比较，不压过查找浮层（档位规则见 globals.css）。 */}
        {/* 右键：选中的文字走选区层（复制、摘录）；PDF 里的链接由 pdf.js 渲染，不是登记的对象。 */}
        <ObjectContextMenu linkSource="document" surface="pdf_preview">
          <div ref={attachContainer} className="absolute inset-0 isolate overflow-auto">
            <div ref={viewerElement} className="pdfViewer" />
          </div>
        </ObjectContextMenu>
        <SelectionToolbar state={selection} />
      </div>
    </div>
    </TextSelectionContext.Provider>
  );
}
