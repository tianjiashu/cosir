import { createContext, useContext, useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { ChevronDownIcon } from "lucide-react";

import { useElementSize } from "@/hooks/use-element-size";
import { worthClamping } from "@/lib/layout/content-clamp";
import { cn } from "@/lib/utils";

/** 渐隐占收起高度的比例与上限：两三行的短内容也只淡最后一点，不会整段发虚。 */
const FADE_RATIO = 0.3;
const FADE_MAX = 72;

/** 展开外面那一层：里层点了「显示全部」会让外层变长，外层若因此收起，用户要点两次才看得全。 */
const ExpandOuter = createContext<() => void>(() => undefined);

/**
 * 长内容收起到 `limit` 高、给「显示全部 / 收起」：应用里要不要收起、怎么量、怎么淡出都只在这里，各处只说收起后留多高。
 *
 * 量的是里面那层内容的布局高度，与此刻收没收起无关，所以展开、收起、改窗口宽度都得出同一个答案；值不值得收见
 * `worthClamping`。不收起时完全不裁切，公式、字形超出行框的部分也露得出来。展开后整段铺开而不是在框内滚动：外面本来就在
 * 滚，再嵌一个滚动区会吞掉滚轮。
 *
 * 开合状态由调用方持有：要在虚拟列表卸载后保留的放开合 store，其余放组件状态。`anchor="end"` 收起时留末尾、顶部渐隐
 * （终端输出有用的是结尾）。`className` 给裁切的那层，横向可滚的内容在这里写 `overflow-x-auto`。
 */
export function ClampedContent({ limit, open, onOpenChange, anchor = "start", className, children }: {
  limit: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  anchor?: "start" | "end";
  className?: string;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [content, { height }] = useElementSize<HTMLDivElement>();
  const id = useId();
  const expandOuter = useContext(ExpandOuter);
  const expand = () => {
    onOpenChange(true);
    expandOuter();
  };
  const clampable = worthClamping(height, limit);
  const collapsed = clampable && !open;
  useLayoutEffect(() => {
    if (anchor === "end" && collapsed && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [anchor, collapsed, height]);
  const fade = Math.min(FADE_MAX, limit * FADE_RATIO);
  return (
    <>
      <div
        ref={box}
        id={id}
        data-clamped={collapsed || undefined}
        className={cn(collapsed && "overflow-hidden", className)}
        style={collapsed ? { maxHeight: limit, maskImage: `linear-gradient(to ${anchor === "end" ? "top" : "bottom"}, #000 calc(100% - ${fade}px), transparent)` } : undefined}
      >
        {/* 自成一体的排版块：首尾块的外边距算在里面，量到的才是全文高度。 */}
        <div ref={content} className="flow-root"><ExpandOuter.Provider value={expand}>{children}</ExpandOuter.Provider></div>
      </div>
      {clampable && (
        <button
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => (open ? onOpenChange(false) : expand())}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 mt-1 flex h-6 w-fit items-center gap-1 rounded-sm text-xs outline-none focus-visible:ring-2"
        >
          {open ? "收起" : "显示全部"}
          <ChevronDownIcon aria-hidden="true" className={cn("size-3.5 transition-transform", open && "rotate-180")} />
        </button>
      )}
    </>
  );
}
