import { cjk } from "@streamdown/cjk";
import { math } from "@streamdown/math";
import { mermaid } from "@streamdown/mermaid";
import { defaultRehypePlugins, type MermaidOptions, type StreamdownProps } from "streamdown";
import "katex/dist/katex.min.css";

import { useThemeState, type ThemeState } from "@/lib/theme/theme-preference";
import { codeHighlightPlugin } from "./code-highlight-plugin";
import { rehypeRemoteImageLinks } from "./remote-image-links";
import { rehypeTableCellContent } from "./table-cell-content";

/**
 * 所有 Markdown 渲染面共用的 Streamdown 插件配置（流式的 `MarkdownText` 与整篇渲染的 `StaticMarkdown`）。
 *
 * 该配置只声明解析与展示能力，不负责消息状态、流式传输或持久化。模块级单例保证消息 token 更新时
 * 不会重新创建插件对象。代码块着色用全应用唯一的着色服务（`code-highlight-plugin.ts`）。
 */
export const markdownPlugins = {
  code: codeHighlightPlugin,
  math,
  mermaid,
  cjk,
} as const;

/**
 * 所有 Markdown 渲染面共用的 HTML 处理：允许内嵌 HTML，再按 GitHub 同款白名单清洗。
 *
 * 流水线就是 Streamdown 的默认 rehype 插件、只去掉 rehype-harden。默认清单归库维护（允许内嵌 HTML、清洗、
 * 给 id 与页内锚点加防 DOM clobber 的前缀等步骤及其顺序），这里不手工列举要保留哪几步，升级时才不会悄悄
 * 落下新的一步、让脚注与页内锚点对不上。
 *
 * 链接的安全边界就是清洗加上链接打开入口（`components/links`）：清洗去掉 `javascript:`、`file:` 等协议，
 * 相对地址原样保留；是否可打开、打开到哪由 `resolveLink` 判定。不用 rehype-harden：它把相对地址改写成以
 * `/` 开头的路径（`../a.md` 变成 `/a.md`），丢掉相对关系，而它额外的协议拦截已由打开入口覆盖。同理，
 * 流式路径的适配器 `@assistant-ui/react-streamdown` 固定在 0.3.13：0.3.23 起它在流式路径无条件前置
 * rehype-harden（旧版只在使用方传 `security` 时才加），会把对话里的相对链接直接换成占位文本。网站图片换成
 * 链接（`remote-image-links.ts`），界面不直接请求网站；单元格内容包一层供列宽计算（`table-cell-content.ts`）。
 */
export const markdownRehypePlugins = [
  ...Object.values(defaultRehypePlugins).filter((plugin) => plugin !== defaultRehypePlugins.harden),
  rehypeRemoteImageLinks,
  rehypeTableCellContent,
] as NonNullable<StreamdownProps["rehypePlugins"]>;

type ResolvedTheme = ThemeState["resolvedTheme"];

/*
 * Mermaid 的 base 主题用 khroma 从这些色值推导其余颜色，只接受具体色值、不认
 * CSS 变量，因此这里按 globals.css 的中性色 token 手工换算成 hex；token 改动时同步。
 * 线条比 --border 深一档：--border 用作图形描边会在白底上几乎看不见。
 */
const MERMAID_PALETTE: Record<ResolvedTheme, Record<string, string>> = {
  light: {
    background: "#ffffff",
    primaryColor: "#f5f5f5",
    primaryTextColor: "#0a0a0a",
    primaryBorderColor: "#d4d4d4",
    secondaryColor: "#fafafa",
    tertiaryColor: "#ffffff",
    lineColor: "#737373",
    textColor: "#0a0a0a",
    noteBkgColor: "#fafafa",
    noteBorderColor: "#d4d4d4",
    noteTextColor: "#404040",
  },
  dark: {
    background: "#0a0a0a",
    primaryColor: "#262626",
    primaryTextColor: "#fafafa",
    primaryBorderColor: "#404040",
    secondaryColor: "#171717",
    tertiaryColor: "#0a0a0a",
    lineColor: "#a1a1a1",
    textColor: "#fafafa",
    noteBkgColor: "#171717",
    noteBorderColor: "#404040",
    noteTextColor: "#d4d4d4",
  },
};

const mermaidOptionsCache = new Map<ResolvedTheme, MermaidOptions>();

/*
 * 字体取应用的 --app-font-sans，而不是插件默认的 monospace：中文在等宽字体下
 * 字宽失衡。Mermaid 按此字体测量文字并写进 SVG，下载的 SVG/PNG 也会带上，
 * 所以必须是解析后的字体栈而非 var()。
 */
function buildMermaidOptions(theme: ResolvedTheme): MermaidOptions {
  const root = getComputedStyle(document.documentElement);
  const fontFamily = root.getPropertyValue("--app-font-sans").trim();
  // 图里的文字比正文小一档、取 `text-sm`；Mermaid 按像素量文字宽度，rem 令牌在这里换算成 px。
  const fontSize = `${parseFloat(root.getPropertyValue("--text-sm")) * parseFloat(root.fontSize)}px`;
  return {
    config: {
      securityLevel: "strict",
      theme: "base",
      darkMode: theme === "dark",
      fontFamily,
      themeVariables: { ...MERMAID_PALETTE[theme], fontFamily, fontSize },
    },
  };
}

/**
 * 所有 Streamdown 实例共用的 Mermaid 选项，随应用明暗主题切换。
 *
 * 每个主题只构建一次并缓存：Streamdown 以 config 对象身份决定是否重渲染图表，
 * 同一主题下身份稳定，切换主题时身份变化会让已渲染的图表按新配色重绘。
 */
export function useMermaidOptions(): MermaidOptions {
  const { resolvedTheme } = useThemeState();
  let options = mermaidOptionsCache.get(resolvedTheme);
  if (!options) {
    options = buildMermaidOptions(resolvedTheme);
    mermaidOptionsCache.set(resolvedTheme, options);
  }
  return options;
}
