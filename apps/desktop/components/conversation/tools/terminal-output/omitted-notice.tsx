import { contextTargetRef } from "@/lib/context-menu/context-targets";
import { desktopHost } from "@/lib/desktop-host";
import type { LinkTarget } from "@/lib/links/resolve-link";

/** 打开完整输出需要的链接能力：与卡片「启动目录」按钮同一个打开入口。 */
export type OmittedNoticeLinks = {
  open: (target: LinkTarget) => void;
};

/**
 * 命令卡片输出被截断时的提示：说明「前面省略 N 行」，有完整输出时给一个「在文件夹中显示」入口。
 *
 * 后端卡片只保留最近一段原始输出（窗口规则见 `core/tool/terminal_output_window.py`），超过模型预算时完整输出
 * 边跑边写进会话临时目录（工作区之外，见后端 `FullOutputFile`），所以只能交给系统在文件夹中显示；没有桌面宿主
 * （浏览器开发模式）时不给入口。这里不自己截断，只读展示数据。
 */
export function OmittedOutputNotice({
  omittedLines,
  fullOutputPath,
  links,
}: {
  omittedLines?: number;
  fullOutputPath?: string;
  links: OmittedNoticeLinks;
}) {
  if (omittedLines === undefined || omittedLines <= 0) return null;
  const target: LinkTarget | null = fullOutputPath && desktopHost ? { kind: "reveal", path: fullOutputPath } : null;
  return (
    <p className="text-muted-foreground flex flex-wrap items-center gap-2 text-xs" data-terminal-output-omitted={omittedLines}>
      <span>前面省略 {omittedLines} 行</span>
      {target && <button ref={contextTargetRef({ kind: "link", target })} type="button" className="hover:text-foreground underline-offset-2 hover:underline" onClick={() => links.open(target)}>在文件夹中显示完整输出</button>}
    </p>
  );
}
