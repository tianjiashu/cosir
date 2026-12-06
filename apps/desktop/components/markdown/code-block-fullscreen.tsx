import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { XIcon } from "lucide-react";
import { Streamdown, type StreamdownProps } from "streamdown";

import { MARKDOWN_LINK_COMPONENTS } from "@/components/links/markdown-links";
import { markdownPlugins, markdownRehypePlugins } from "@/components/markdown/markdown-rendering-config";

/*
 * 模块级常量：Streamdown 最外层的缓存按引用比较插件与 `components`。正文沿用对话同一套解析、清洗与着色，
 * 全屏里看到的与消息里的代码块一个样；取消限高（浮层自己滚动），关掉库自带的操作条（浮层只留退出）。
 */
const STREAMDOWN_OPTIONS = {
  mode: "static",
  plugins: markdownPlugins,
  rehypePlugins: markdownRehypePlugins,
  components: MARKDOWN_LINK_COMPONENTS,
  controls: false,
  codeBlockMaxHeight: "none",
} as const satisfies Pick<StreamdownProps, "mode" | "plugins" | "rehypePlugins" | "components" | "controls" | "codeBlockMaxHeight">;

/** 围栏要比代码里最长的一串反引号还长，嵌在代码里的 Markdown 围栏才不会被当成结束（CommonMark 的规则）。 */
function fenceFor(code: string): string {
  const longestRun = code.match(/`+/g)?.reduce((longest, run) => Math.max(longest, run.length), 0) ?? 0;
  return "`".repeat(Math.max(3, longestRun + 1));
}

/**
 * 代码块全屏：铺满窗口的浮层，只看这一块。长行在这里按窗口宽度折行（正文里不折、横向滚动）。
 *
 * 内容由调用方持有（对话里的代码块），流式输出时浮层里跟着更新。焦点锁定、Esc 关闭、焦点归还、背景不可交互与
 * 滚动锁定交给 base-ui Dialog；退出靠右上角的按钮或 Esc。渲染面标成 `code-block-fullscreen`，外框、语言名与折行
 * 由它自己的样式给（`styles/markdown.css`），不按对话里的代码块排。
 */
export function CodeBlockFullscreen({ open, onOpenChange, code, language, label }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  code: string;
  language: string;
  /** 语言名，和代码块角标用的是同一个（没有信息量的语言不传）。 */
  label: string | null;
}) {
  const fence = fenceFor(code);
  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-overlay bg-black/80 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <DialogPrimitive.Popup className="bg-background fixed inset-0 z-overlay flex flex-col outline-none duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0">
          <DialogPrimitive.Title className="sr-only">代码全屏</DialogPrimitive.Title>
          <div className="flex h-14 shrink-0 items-center justify-between gap-4 px-6">
            <span className="text-muted-foreground text-sm">{label}</span>
            <DialogPrimitive.Close
              aria-label="退出全屏"
              className="text-muted-foreground hover:bg-accent hover:text-accent-foreground cursor-pointer rounded-md p-2"
            >
              <XIcon className="size-5" />
            </DialogPrimitive.Close>
          </div>
          <div data-slot="code-block-fullscreen-scroll" tabIndex={0} aria-label="代码" className="min-h-0 flex-1 overflow-auto px-6 pb-6 outline-none">
            <Streamdown {...STREAMDOWN_OPTIONS} data-markdown-surface="code-block-fullscreen" className="aui-md">
              {`${fence}${language}\n${code}\n${fence}`}
            </Streamdown>
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
