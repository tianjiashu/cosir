import { isValidElement, useState, type ComponentProps, type ReactNode } from "react";
import { Maximize2Icon } from "lucide-react";
import { CodeBlockCopyButton, CodeBlockDownloadButton, defaultComponents, type ExtraProps } from "streamdown";

import { CodeBlockFullscreen } from "@/components/markdown/code-block-fullscreen";

type CodeElementProps = ComponentProps<"code"> & ExtraProps;

/* 与库取语言名的写法一致：`language-` 之后到空白为止。 */
const LANGUAGE_CLASS = /language-(\S+)/;
/** 这些「语言」不说明代码是什么，不当语言名显示。 */
const UNLABELLED_LANGUAGES = new Set(["text", "txt", "plain", "plaintext"]);

/** 代码原文：库把它作为 `code` 的子节点交给组件，是文本节点或包着一层文本的元素。 */
function codeText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (isValidElement<{ children?: unknown }>(children) && typeof children.props.children === "string") return children.props.children;
  return "";
}

function languageLabel(language: string): string | null {
  return language && !UNLABELLED_LANGUAGES.has(language.toLowerCase()) ? language : null;
}

/**
 * 对话里的代码块：库的代码块（高亮正文）加应用自己的角标——右上角的语言名，和悬停才出现的复制、下载、全屏
 * （显隐规则在 globals.css 的「悬停才出现」一处；悬停时语言名让位给按钮）。正文里不限高、长行不折，放不下时
 * 横向滚动、右缘渐隐（`styles/markdown.css`）。
 *
 * 行内代码与 Mermaid 图表也走 `code` 组件，原样交还给库。复制与下载复用库的按钮，剪贴板与文件命名同其他渲染面一致。
 */
export function ConversationCodeBlock({ node, className, children, ...props }: CodeElementProps) {
  const [fullscreen, setFullscreen] = useState(false);
  const language = LANGUAGE_CLASS.exec(className ?? "")?.[1] ?? "";
  // 库给块级代码打 `data-block`（行内代码没有）；全屏按钮要等代码块出现，状态钩子必须无条件调用。
  if (!("data-block" in props) || language === "mermaid") {
    return <defaultComponents.code node={node} className={className} {...props}>{children}</defaultComponents.code>;
  }
  const code = codeText(children);
  const label = languageLabel(language);
  return (
    <div data-conversation-code-block data-reveal-scope className="relative my-4">
      <defaultComponents.code node={node} className={className} {...props}>{children}</defaultComponents.code>
      {label && (
        <span data-reveal-conceal className="text-muted-foreground pointer-events-none absolute top-[9px] right-3.5 text-xs leading-[18px]">
          {label}
        </span>
      )}
      <div data-conversation-code-block-toolbar data-reveal className="absolute top-1 right-2 flex items-center gap-0.5">
        <CodeBlockCopyButton code={code} title="复制" aria-label="复制代码" />
        <CodeBlockDownloadButton code={code} language={language} title="下载" aria-label="下载代码" />
        <button type="button" title="全屏" aria-label="全屏查看" onClick={() => setFullscreen(true)}>
          <Maximize2Icon size={14} aria-hidden="true" />
        </button>
      </div>
      <span data-conversation-code-block-end-fade aria-hidden="true" className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-linear-to-l from-background to-transparent" />
      <CodeBlockFullscreen open={fullscreen} onOpenChange={setFullscreen} code={code} language={language} label={label} />
    </div>
  );
}
