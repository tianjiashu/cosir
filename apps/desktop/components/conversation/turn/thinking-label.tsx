import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties } from "react";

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
export function ThinkingLabel({ active, className, style, ref: outerRef, ...props }: ComponentProps<"span"> & { active: boolean; children: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  // 调用方（活动行量宽度）也要拿到这个元素：两个引用都指向它。
  const setRef = useCallback((element: HTMLSpanElement | null) => {
    ref.current = element;
    if (typeof outerRef === "function") outerRef(element);
    else if (outerRef) outerRef.current = element;
  }, [outerRef]);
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
  return <span {...props} ref={setRef} data-thinking-active={active}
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
 * 活动行换一步时的过渡（「最安静」）：旧内容立即消失，新内容淡入，没有滑动、没有两层叠放。内容一变就换 `key`
 * 重挂，所以连续快速切换时只剩最后一个、淡入从头再来，不会叠出残影；首次挂载不动画，否则翻页、重连时每一行都会闪一下。
 * 减少动态效果时由全局规则停掉淡入，等同硬切。图标与文字用同一个节拍（`activity-fade-in`）。
 */
function useContentStep(content: unknown): number {
  const [state, setState] = useState({ content, step: 0 });
  if (!Object.is(state.content, content)) setState({ content, step: state.step + 1 });
  return Object.is(state.content, content) ? state.step : state.step + 1;
}

const FADE_IN = "motion-safe:animate-activity-fade-in";

/**
 * 活动行行首的图标格：段头的汇总态与 `ActivityStatus` 共用，与调用行图标同尺寸，展开后与下方竖线、调用行图标对齐。
 * 格子恒在，思考（`null`）画一个小圆点占位，所以思考与执行来回切换时文字不横移。换一步时新图标淡入（见 `useContentStep`）。
 */
export function ActivityIcon({ name }: { name: string | null | undefined }) {
  const step = useContentStep(name);
  return <span data-slot="activity-icon" aria-hidden="true" className="relative size-3.5 shrink-0 overflow-hidden">
    <span key={step} className={cn("absolute inset-0 flex items-center justify-center", step > 0 && FADE_IN)}>
      {name === null ? <span className="size-1 rounded-full bg-current opacity-70" /> : <ToolIcon name={name} className="size-3.5" />}
    </span>
  </span>;
}

/**
 * 回合当前活动：运行中文案扫光，挂起等待与停止静止。读屏播报与定位都认这一个元素，同一时刻只有一个所有者
 * （运行中的活动段、回复出现前的线程级行，或停止行）；三处同一个图标槽，交接时不跳。
 *
 * 文字外面一层定宽容器：每次换文案在布局阶段量出新文字的自然宽度写成具体值，宽度平滑过渡，跟在后面的计时随之
 * 平移、不横跳（`width: auto` 换内容时计算值不变，不会触发过渡，所以只能量）。窄行里容器仍可收缩，文字照常省略。
 */
export function ActivityStatus({ feedback, className }: { feedback: ActivityFeedback; className?: string }) {
  const step = useContentStep(feedback.label);
  const labelRef = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState<number>();
  useLayoutEffect(() => {
    if (labelRef.current) setWidth(labelRef.current.scrollWidth);
  }, [feedback.label]);
  return <span data-slot="current-activity" role="status" aria-live="polite" className={cn("text-muted-foreground flex min-w-0 items-center gap-1.5", className)}>
    <ActivityIcon name={feedback.icon} />
    <span data-slot="current-activity-text" className="min-w-0 overflow-hidden motion-safe:transition-[width] motion-safe:duration-[220ms] motion-safe:ease-[cubic-bezier(0.2,0.8,0.2,1)]" style={width === undefined ? undefined : { width }}>
      <ThinkingLabel key={step} ref={labelRef} data-slot="current-activity-label" active={feedback.animated}
        className={cn("max-w-full min-w-0 truncate align-top", step > 0 && FADE_IN)} title={feedback.label}>{feedback.label}</ThinkingLabel>
    </span>
  </span>;
}
