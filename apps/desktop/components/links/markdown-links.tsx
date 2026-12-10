import { SearchIcon } from "lucide-react";
import { createContext, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import type { ExtraProps } from "streamdown";

import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { objectTargetRef } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";
import { LinkTargetIcon } from "./link-target-icon";
import { useReachableTarget } from "./use-reachable-target";
import type { LinkOpener } from "./use-open-link";

const InsideMarkdownLink = createContext(false);

/**
 * 是否在可打开的 Markdown 链接里。链接里的内容只负责显示：点击、右键与拖动都归外层链接，行内代码与图片据此不再自带交互
 * （链接里套按钮时一次操作会同时触发两者，弹层里的点击也会沿 React 树冒泡到链接）。打不开的链接渲染为普通文字，不算。
 */
export const useInsideMarkdownLink = (): boolean => useContext(InsideMarkdownLink);

// 字号在 `styles/markdown.css` 的正文排版里（随所在文字缩放），这里只管外观。
const INLINE_CODE_CLASS = "rounded bg-[var(--inline-code-background,var(--muted))] px-1.5 py-0.5 font-mono";

type MarkdownLinkScopeValue = { opener: LinkOpener; documentDir?: string; icons: boolean };

const MarkdownLinkScopeContext = createContext<MarkdownLinkScopeValue | null>(null);

/**
 * Markdown 渲染面的链接作用域：这一片 Markdown 里的链接与行内代码交给哪个打开器解析、描述和打开。每个渲染面
 * （对话线程、文件预览、Skill 详情、配置编辑器的预览）在 `StaticMarkdown` / `MarkdownText` 外层声明一次；
 * 打开到哪里（文件浏览器、Skill 阅读区）、认不认工作区路径都由打开器决定，这里没有开关。
 *
 * 用 context 而不是把打开器闭包进组件再换组件实例：Streamdown 最外层的缓存比较不看 `components`，正文不变
 * 就不重渲染，打开器换了（工作区信息晚于第一帧到达、所属会话变了）链接也不会跟着变——先到的消息里链接
 * 一直是纯文本，点击也一直用旧的打开器。context 的变化穿透任何一层缓存，只重渲染读它的链接。
 *
 * `documentDir` 只在文档里给出（相对打开器的根），相对链接按文档目录解析。`icons` 只在对话里开启。
 */
export function MarkdownLinkScope({ opener, documentDir, icons = false, children }: {
  opener: LinkOpener;
  documentDir?: string;
  icons?: boolean;
  children: ReactNode;
}) {
  const value = useMemo(() => ({ opener, documentDir, icons }), [opener, documentDir, icons]);
  return <MarkdownLinkScopeContext.Provider value={value}>{children}</MarkdownLinkScopeContext.Provider>;
}

/** 读当前链接作用域；渲染面没声明时直接报错，而不是退回 Streamdown 的默认链接（绕过打开器）。 */
export function useMarkdownLinkScope(): MarkdownLinkScopeValue {
  const scope = useContext(MarkdownLinkScopeContext);
  if (!scope) throw new Error("Markdown 渲染面要放在 MarkdownLinkScope 里，链接才知道交给哪个打开器");
  return scope;
}

/**
 * Markdown 的链接组件（`a` 与行内代码），所有 Streamdown 实例共用、身份恒定。可点的链接把目标登记给右键菜单
 * （`object-targets`），点击与右键用同一个目标。只负责识别：解析不出目标的
 * 链接（其他协议、工作区外路径）与点过确认不存在的路径（`useReachableTarget`）渲染为纯文本，不给出点了没反应的入口。保留 `<a href>` 语义便于键盘访问，
 * 点击时拦下默认导航。行内代码是字面内容，不带图标。字重与折行继承所在文字，颜色与下划线在 `styles/markdown.css` 统一定义。
 */
function MarkdownLink({ href, children, className, node, ...props }: ComponentProps<"a"> & ExtraProps) {
  void node; // hast 节点只供渲染器内部使用，不能透传成 DOM 属性。
  const { opener, documentDir, icons } = useMarkdownLinkScope();
  const target = useReachableTarget(href ? opener.resolve(href, documentDir) : null, opener.fileScope);
  const drag = useObjectDrag(target && { kind: "link", target });
  if (!target) return <span className={className}>{children}</span>;
  return (
    <a
      {...props}
      ref={objectTargetRef({ kind: "link", target })}
      // 指向文件的链接拖出的是文件本身（与其他各处同一个对象）；网址等不可拖的不写 `draggable`，保留浏览器拖出链接地址。
      {...(drag.draggable ? drag : {})}
      href={href}
      data-streamdown="link"
      title={opener.describe(target)}
      className={className}
      onClick={(event) => {
        event.preventDefault();
        opener.open(target, event.currentTarget);
      }}
    >
      {icons && <LinkTargetIcon target={target} className="mr-[0.25em]" />}
      <InsideMarkdownLink.Provider value>{children}</InsideMarkdownLink.Provider>
    </a>
  );
}
/**
 * 行内代码：解析出工作区目标时可点。包装只能用行内元素（span）：按钮与 inline-flex 是不可拆的整块，长路径放不下
 * 时会整块挤到下一行、把正文从中间截断，按钮还默认居中。可点路径因此是 `role="button"` 的 span，自己接回车与空格；
 * 长到一行放不下时由正文排版的 `overflow-wrap`（styles/markdown.css）断开。
 */
function InlineCode({ className, children, node, ...props }: ComponentProps<"code"> & ExtraProps) {
  void node;
  const { opener, documentDir } = useMarkdownLinkScope();
  const insideLink = useInsideMarkdownLink();
  const target = useReachableTarget(typeof children === "string" && !insideLink ? opener.resolveCode(children, documentDir) : null, opener.fileScope);
  const drag = useObjectDrag(target && target.kind !== "filename-search" ? { kind: "link", target } : null);
  const code = (
    <code className={cn(INLINE_CODE_CLASS, className)} data-streamdown="inline-code" {...props}>
      {children}
    </code>
  );
  if (!target) return code;
  if (target.kind === "filename-search") return (
    <span data-slot="workspace-file-mention" data-reveal-scope>
      {code}
      <button
        type="button"
        title={opener.describe(target)}
        aria-label={`查找文件 ${target.query}`}
        onClick={() => opener.open(target)}
        data-reveal
        className="ml-0.5 inline-flex align-middle rounded text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring"
      >
        <SearchIcon className="size-3.5" aria-hidden="true" />
      </button>
    </span>
  );
  return (
    <span
      ref={objectTargetRef({ kind: "link", target })}
      {...drag}
      role="button"
      tabIndex={0}
      data-slot="workspace-code-link"
      title={opener.describe(target)}
      onClick={() => opener.open(target)}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        opener.open(target);
      }}
      className="cursor-pointer focus-visible:outline-2 focus-visible:outline-ring"
    >
      {code}
    </span>
  );
}

export const MARKDOWN_LINK_COMPONENTS = { a: MarkdownLink, inlineCode: InlineCode } as const;

