import { cn } from "@/lib/utils";

/**
 * 「在干活」的呼吸点：实心小圆点，外圈一层光晕缓缓扩散淡出。表达「活着、在动」，节奏比转圈慢、安静；
 * 「在等」用静止的时钟（与会话页挂起那一行同一个图标），两者靠形状区分。减少动态效果时光晕不画，只剩圆点。
 * 颜色跟随文字（`currentColor`），由调用方定色调与尺寸。
 */
export function ActivityPulse({ className, label }: { className?: string; label?: string }) {
  return (
    <span
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      title={label}
      data-activity-pulse
      className={cn("relative inline-flex size-3.5 shrink-0 items-center justify-center", className)}
    >
      <span data-activity-pulse-halo className="animate-activity-pulse absolute size-1.5 rounded-full bg-current" />
      <span className="relative size-1.5 rounded-full bg-current" />
    </span>
  );
}
