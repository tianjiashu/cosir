import { createContext, useContext, type ReactNode } from "react";
import type { StreamdownProps } from "streamdown";

import { MARKDOWN_LINK_COMPONENTS } from "@/components/links/markdown-links";
import { ConversationCodeBlock } from "@/components/markdown/conversation-code-block";

/**
 * Markdown 渲染面：这一片 Markdown 画在哪，决定代码块这类块级内容的外观与行为。事实只有这一个：
 * 组件、Streamdown 选项与 CSS（渲染组件写在根节点上的 `data-markdown-surface`）都从这里读。
 *
 * - 对话线程的消息区（回复与旁白、用户消息、Agent 来信）是 `conversation`：代码块不限高、长行不折，由应用
 *   自己画操作条（复制、下载、全屏），库自带的代码块操作条关掉。
 * - 文档类渲染面（文件预览、配置预览、Skill 详情、输入框上方的摘录条）不在任何声明之内，用 Streamdown 默认的
 *   代码块：标题行、悬停出现的复制与下载、限高可滚动。
 *
 * 用 context 而不是按 DOM 祖先（`.aui-thread-root`）判断：输入框挂在同一个线程子树里，它的摘录条不是对话里的内容。
 */
export type MarkdownSurfaceKind = "conversation";

const MarkdownSurfaceContext = createContext<MarkdownSurfaceKind | null>(null);

export function MarkdownSurface({ kind, children }: { kind: MarkdownSurfaceKind; children: ReactNode }) {
  return <MarkdownSurfaceContext.Provider value={kind}>{children}</MarkdownSurfaceContext.Provider>;
}

/*
 * 只按用到的字段声明，不借用任何一方的完整选项类型：流式路径的适配器 0.3.13 与 Streamdown 2.8 各有一份 `ControlsConfig`，
 * 形状不同、互不兼容。
 */
type SurfaceProps = {
  components?: StreamdownProps["components"];
  controls?: { code: boolean };
  codeBlockMaxHeight?: "none";
  "data-markdown-surface"?: MarkdownSurfaceKind;
};

// 模块级常量：Streamdown 最外层的缓存按引用比较 `components` 等属性，每次渲染新建会让正文一直重解析。
const CONVERSATION_PROPS: SurfaceProps = {
  components: { ...MARKDOWN_LINK_COMPONENTS, code: ConversationCodeBlock },
  controls: { code: false },
  codeBlockMaxHeight: "none",
  "data-markdown-surface": "conversation",
};
const DOCUMENT_PROPS: SurfaceProps = { components: MARKDOWN_LINK_COMPONENTS };

/** 两个渲染组件（`MarkdownText`、`StaticMarkdown`）按当前渲染面传给 Streamdown 的属性，展开即可。 */
export function useMarkdownSurfaceProps(): SurfaceProps {
  return useContext(MarkdownSurfaceContext) === "conversation" ? CONVERSATION_PROPS : DOCUMENT_PROPS;
}
