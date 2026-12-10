import { useId, type ReactNode } from "react";
import { XIcon } from "lucide-react";
import { MiddleTruncate } from "@/components/ui/middle-truncate";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type InlineTokenProps = {
  icon: ReactNode;
  name: string;
  detail?: string;
  description: string;
  preserveExtension?: boolean;
  tone?: "neutral" | "skill";
  open?: { label: string; disabled?: boolean; onClick: () => void };
  remove?: { label: string; disabled?: boolean; onClick: () => void };
};

/** 仅承载行内标签的排版和操作外观；文档编辑、附件事实及打开路径由调用方拥有。 */
export function InlineToken({
  icon, name, detail, description, preserveExtension = false,
  tone = "neutral", open, remove,
}: InlineTokenProps) {
  const descriptionId = useId();
  const label = (
    <>
      <span className="cosir-inline-token-icon" aria-hidden="true">{icon}</span>
      {/* 文件名与交付物胶囊同一条截断规则（`MiddleTruncate`）；目录没有扩展名可保，整段从末尾截断。 */}
      {preserveExtension
        ? <MiddleTruncate text={name} className="cosir-inline-token-name" />
        : <span className="cosir-inline-token-name"><span className="truncate">{name}</span></span>}
      {detail && <span className="cosir-inline-token-detail">{detail}</span>}
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span />}
        className="cosir-inline-token"
        data-inline-token="true"
        data-tone={tone}
        contentEditable={false}
      >
        {open ? (
          <button
            type="button"
            className="cosir-inline-token-label cosir-inline-token-open"
            aria-label={open.label}
            aria-describedby={descriptionId}
            disabled={open.disabled}
            // 左键按下不 preventDefault：那样 Chromium 不会从这里开始拖动，而胶囊几乎整块都是这个按钮，登记为对象的胶囊就拖
            // 不出去（拖到访达、拖回输入框）；点开本就把注意力交给面板，输入框失焦可以接受。其余键（右键）仍拦下：放过时编辑器
            // 会按下键改选区、重绘胶囊，刚打开的右键菜单随触发元素卸载而关掉。移除按钮照旧不让输入框失焦。
            onMouseDown={(event) => { if (event.button !== 0) event.preventDefault(); }}
            onClick={open.onClick}
          >{label}</button>
        ) : <span className="cosir-inline-token-label">{label}</span>}
        {remove && (
          <button
            type="button"
            className="cosir-inline-token-remove"
            aria-label={remove.label}
            aria-describedby={descriptionId}
            disabled={remove.disabled}
            onMouseDown={(event) => event.preventDefault()}
            onClick={remove.onClick}
          ><XIcon aria-hidden="true" /></button>
        )}
      </TooltipTrigger>
      <TooltipContent id={descriptionId} role="tooltip">{description}</TooltipContent>
    </Tooltip>
  );
}
