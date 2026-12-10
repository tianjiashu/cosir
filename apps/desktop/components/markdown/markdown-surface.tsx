import { createContext, useContext, type ComponentProps, type ReactNode } from "react";
import type { ExtraProps, StreamdownProps } from "streamdown";

import { MARKDOWN_LINK_COMPONENTS } from "@/components/links/markdown-links";
import { ConversationCodeBlock } from "@/components/markdown/conversation-code-block";
import { MarkdownImage } from "@/components/markdown/markdown-image";

/**
 * Markdown 渲染面：这一片 Markdown 画在哪，决定代码块、表格这些块体的外观与行为。事实只有这一个：
 * 组件、Streamdown 选项与 CSS（渲染组件写在根节点上的 `data-markdown-surface`）都从这里读。
 *
 * 块体的高度上限也在这里定，两个渲染面都显式写出来，不留库的默认值（Streamdown 默认代码块 400px、表格 300px）：
 *
 * - 对话线程的消息区（回复与旁白、用户消息、Agent 来信）是 `conversation`：代码块与表格都不限高，按原高度铺开，
 *   长内容由对话视口滚动；代码块由应用自己画操作条（复制、下载、全屏），库自带的代码块操作条关掉。
 * - 文档类渲染面（文件预览、配置预览、Skill 详情、输入框上方的摘录条）不在任何声明之内：代码块保留 400px
 *   内部滚动，长代码不该把预览面板吞满；表格同样不限高——表内再套一层纵向滚动没有意义，行还会被切一半。
 *
 * Mermaid 图是例外：库没有对应选项，它的容器限高（70vh）由 `styles/markdown.css` 取消。
 *
 * 图片两个渲染面都用 `MarkdownImage`（工作区与本机文件经应用资源地址显示、点开灯箱、登记图片对象），不留库默认的 img：
 * 默认组件直接拿原始地址加载，相对路径显示不出来，也没有灯箱与右键动作。两面只差打开器日志里的来源界面。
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
  codeBlockMaxHeight?: "none" | number;
  tableMaxHeight?: "none";
  "data-markdown-surface"?: MarkdownSurfaceKind;
};

type ImageProps = ComponentProps<"img"> & ExtraProps;
const ConversationImage = (props: ImageProps) => <MarkdownImage {...props} linkSource="message" />;
const DocumentImage = (props: ImageProps) => <MarkdownImage {...props} linkSource="document" />;

// 模块级常量：Streamdown 最外层的缓存按引用比较 `components` 等属性，每次渲染新建会让正文一直重解析。
const CONVERSATION_PROPS: SurfaceProps = {
  components: { ...MARKDOWN_LINK_COMPONENTS, code: ConversationCodeBlock, img: ConversationImage },
  controls: { code: false },
  codeBlockMaxHeight: "none",
  tableMaxHeight: "none",
  "data-markdown-surface": "conversation",
};
const DOCUMENT_PROPS: SurfaceProps = {
  components: { ...MARKDOWN_LINK_COMPONENTS, img: DocumentImage },
  // 数字是 Streamdown 的默认值，这里显式钉住：库换默认值时预览面板的阅读手感不跟着变。
  codeBlockMaxHeight: 400,
  tableMaxHeight: "none",
};

/** 两个渲染组件（`MarkdownText`、`StaticMarkdown`）按当前渲染面传给 Streamdown 的属性，展开即可。 */
export function useMarkdownSurfaceProps(): SurfaceProps {
  return useContext(MarkdownSurfaceContext) === "conversation" ? CONVERSATION_PROPS : DOCUMENT_PROPS;
}
