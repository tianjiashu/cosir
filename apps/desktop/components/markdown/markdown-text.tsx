import { StreamdownTextPrimitive } from "@assistant-ui/react-streamdown";

import { markdownPlugins, markdownRehypePlugins, useMermaidOptions } from "@/components/markdown/markdown-rendering-config";
import { MarkdownSourceBlock } from "@/components/markdown/markdown-source-block";
import { useMarkdownSurfaceProps } from "@/components/markdown/markdown-surface";
import { STREAM_REVEAL, StreamRevealScope } from "@/components/markdown/stream-reveal";
import { dollarMath } from "@/lib/markdown/latex-delimiters";

/**
 * Assistant 正文和 reasoning 的唯一 Markdown 边界。
 * Streamdown 负责不完整 Markdown、代码高亮、公式、Mermaid 图表、CJK 标点与流式淡入；
 * 组件本身不解析内容，也不把渲染结果写回 runtime 或服务端；公式的 `\(…\)`、`\[…\]` 写法先换成 `$$`（`dollarMath`）。链接与行内代码里的工作区路径
 * 经链接组件识别、交给外层 `MarkdownLinkScope` 的打开器（对话线程声明，所属 Session 来自线程）。
 * 每个块经 `MarkdownSourceBlock` 登记源文，对话摘录据此把选区换回 Markdown。根节点是 `.aui-md`，排版只在
 * `styles/markdown.css` 一处定义。画在哪个渲染面由外层的 `MarkdownSurface` 声明（见 `markdown-surface.tsx`）。
 * 淡入只给挂载之后新到的字，挂载时已有的正文直接显示（见 `stream-reveal.tsx`）。
 */
export function MarkdownText() {
  const mermaidOptions = useMermaidOptions();
  const { components, ...surfaceProps } = useMarkdownSurfaceProps();
  return (
    <StreamRevealScope>
      <StreamdownTextPrimitive
        mode="streaming"
        preprocess={dollarMath}
        defer
        plugins={markdownPlugins}
        rehypePlugins={markdownRehypePlugins}
        animated={STREAM_REVEAL}
        mermaid={mermaidOptions}
        components={components}
        BlockComponent={MarkdownSourceBlock}
        className="aui-md"
        {...surfaceProps}
      />
    </StreamRevealScope>
  );
}
