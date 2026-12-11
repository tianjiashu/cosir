import { useCallback, useState, type RefObject } from "react";
import { useDomSelectionSource, type TextSelectionState } from "@/components/text-selection/use-text-selection";
import type { QuoteCapsule } from "@/lib/assistant/capsules";
import type { FileSource } from "@/lib/files/file-scope";
import { MarkdownLinkScope } from "@/components/links/markdown-links";
import { useOpenLink } from "@/components/links/use-open-link";
import { StaticMarkdown } from "@/components/markdown/static-markdown";
import type { ReadingAnchor } from "@/lib/reading/reading-anchor";
import { markdownDocumentExcerpt } from "@/lib/text-selection/excerpt-blocks";
import { useRenderedAnchor } from "@/lib/reading/rendered-anchor";

/**
 * 文件预览里的 Markdown 渲染视图。正文图片由共用的 Markdown 图片组件渲染（`components/markdown/markdown-image`：
 * 相对路径按文档目录解析、工作区与本机图片经文件资源显示、点开灯箱、登记图片对象），这里只给链接作用域
 * （打开器与文档目录），不另覆盖 `img`。
 */
export function MarkdownPreview({
  hostRef: host,
  text,
  source,
  anchor,
  onAnchorChange,
  selection,
  resolveSelection,
}: {
  /** 滚动容器；阅读器经它做就地查找与大纲跳转。 */
  hostRef: RefObject<HTMLDivElement | null>;
  text: string;
  source: FileSource;
  /** 打开时恢复到的阅读位置（与源码视图共用）；之后内容异步变高由浏览器的滚动锚定保持。 */
  anchor?: ReadingAnchor;
  onAnchorChange: (anchor: ReadingAnchor) => void;
  /** 选区来源：渲染视图的选区经 `resolveSelection` 换成摘录，交给阅读器的选区浮条。 */
  selection: TextSelectionState;
  resolveSelection: (range: Range, host: HTMLElement) => QuoteCapsule | null;
}) {
  // 选区来源要元素本身（挂载后才有），`host` 这个 ref 仍交给查找与大纲。
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    host.current = node;
    setElement(node);
  }, [host]);
  const resolve = useCallback((range: Range) => (element ? resolveSelection(range, element) : null), [element, resolveSelection]);
  useDomSelectionSource(element, selection, resolve);
  useRenderedAnchor(host, anchor, onAnchorChange);
  const documentDir = source.scope.documentDir(source.path);
  const opener = useOpenLink("document");
  return (
    <div
      ref={attach}
      data-slot="markdown-preview"
      className="h-full overflow-auto px-6 py-5"
    >
      {/* 限制行宽：面板铺满时正文仍保持易读的行长。 */}
      <div className="mx-auto max-w-3xl" {...markdownDocumentExcerpt(text)}>
        <MarkdownLinkScope opener={opener} documentDir={documentDir}>
          <StaticMarkdown>{text}</StaticMarkdown>
        </MarkdownLinkScope>
      </div>
    </div>
  );
}
