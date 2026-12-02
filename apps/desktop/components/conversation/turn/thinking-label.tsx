import { useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";

import type { ActivityFeedback } from "@/lib/assistant/turn/current-activity";
import { cn } from "@/lib/utils";
import { ToolIcon } from "../tools/tool-icons";

/**
 * 「还在运行」的唯一视觉语言：文字上扫过一道高光，调用行标题与活动行共用；动效不改变版面。
 * 字号继承所在行，否则状态结束时文字会跳一档。高光带要窄于最短的标签（「思考中」约 42px，带宽 2em 约 26px）才看得出在扫。
 *
 * 匀速：tw-shimmer 的轨道宽度缺省按 200px 算时长、按元素宽度算行程，长短标签扫得快慢不一；固定轨道又会让
 * 宽于轨道的长标题扫不到尾。所以这里量出标签自身宽度作为轨道，时长由 `--shimmer-speed` 推导，任何宽度速度一致；
 * 每遍之后停一段（`--shimmer-repeat-delay`）再来。高光取不透明的前景色：底色是弱化前景，半透明时两者只差约 30 级灰度，扫了也看不出。
 */
export function ThinkingLabel({ active, className, style, ...props }: ComponentProps<"span"> & { active: boolean; children: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [trackWidth, setTrackWidth] = useState<number>();
  useLayoutEffect(() => {
    const element = ref.current;
    if (!active || !element) return;
    const measure = () => setTrackWidth(Math.round(element.getBoundingClientRect().width));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [active]);
  return <span {...props} ref={ref} data-thinking-active={active}
    style={active && trackWidth ? { ...style, "--shimmer-track-width": `${trackWidth}px` } as CSSProperties : style}
    className={cn(
      "text-muted-foreground inline-block",
      active && "motion-safe:shimmer [--shimmer-speed:80] [--shimmer-repeat-delay:1000] [--shimmer-spread:2em] [--shimmer-angle:0deg] [--shimmer-color:var(--foreground)]",
      className,
    )} />;
}

/** 活动行的版面：回复出现前（线程级）、回合内的活动段与停止行同一行高，交接时不跳。 */
export const CURRENT_ACTIVITY_SLOT = "flex min-h-6 items-center text-2sm";

/**
 * 活动行行首的图标格：段头的汇总态与 `ActivityStatus` 共用，与调用行图标同尺寸，展开后与下方竖线、调用行图标对齐。
 * 格子恒在，思考（`null`）画一个小圆点占位，所以思考与执行来回切换时文字不横移。
 *
 * 换一步时旧图标向上滑出、新图标从下方滑入：两层叠在格内，旧的那层动画结束即卸下。首次挂载不动画，否则翻页、
 * 重连时每一行都会滑一下。减少动态效果时不播动画、旧层直接隐藏，等同硬切。
 */
export function ActivityIcon({ name }: { name: string | null | undefined }) {
  const [glyphs, setGlyphs] = useState<{ current: string | null | undefined; leaving: { name: string | null | undefined } | null; step: number }>(
    { current: name, leaving: null, step: 0 });
  if (glyphs.current !== name) setGlyphs({ current: name, leaving: { name: glyphs.current }, step: glyphs.step + 1 });
  return <span data-slot="activity-icon" aria-hidden="true" className="relative size-3.5 shrink-0 overflow-hidden">
    {glyphs.leaving && <ActivityGlyph key={`out-${glyphs.step}`} name={glyphs.leaving.name}
      className="motion-safe:animate-activity-icon-out motion-reduce:hidden"
      onAnimationEnd={() => setGlyphs(state => ({ ...state, leaving: null }))} />}
    <ActivityGlyph key={glyphs.step} name={glyphs.current} className={glyphs.step > 0 ? "motion-safe:animate-activity-icon-in" : undefined} />
  </span>;
}

function ActivityGlyph({ name, className, onAnimationEnd }: { name: string | null | undefined; className?: string; onAnimationEnd?: () => void }) {
  return <span className={cn("absolute inset-0 flex items-center justify-center", className)} onAnimationEnd={onAnimationEnd}>
    {name === null ? <span className="size-1 rounded-full bg-current opacity-70" /> : <ToolIcon name={name} className="size-3.5" />}
  </span>;
}

/**
 * 回合当前活动：运行中文案扫光，挂起等待与停止静止。读屏播报与定位都认这一个元素，同一时刻只有一个所有者
 * （运行中的活动段、回复出现前的线程级行，或停止行）；三处同一个图标槽，交接时不跳。
 */
export function ActivityStatus({ feedback, className }: { feedback: ActivityFeedback; className?: string }) {
  return <span data-slot="current-activity" role="status" aria-live="polite" className={cn("text-muted-foreground flex min-w-0 items-center gap-1.5", className)}>
    <ActivityIcon name={feedback.icon} />
    <ThinkingLabel data-slot="current-activity-label" active={feedback.animated} className="min-w-0 truncate" title={feedback.label}>{feedback.label}</ThinkingLabel>
  </span>;
}
