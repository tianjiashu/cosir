import { contextOccupancy, formatOccupancy, type ContextOccupancy, type OccupancyLevel } from "@/lib/context-usage/context-occupancy";
import { useSessionContextUsage } from "@/lib/context-usage/context-usage-store";
import { cacheHitRate, formatTokenCount, type TokenUsage } from "@/lib/model/token-usage";
import { cn } from "@/lib/utils";

/**
 * 「上下文」卡（会话侧栏）：这个 Session 的窗口占用，与最近一步的用量明细。只读 snapshot 顶层 `contextUsage`，后端在
 * 每个模型步提交后更新，运行中就会动；撤回、分叉后的值也由后端给出，前端不推断。
 *
 * 明细是一次请求的用量，不是整个会话的花费，不能逐步累加。厂商没给的项不列出来。
 */

/** 高低只由占用条的颜色表达，数字保持次要色。 */
const BAR_CLASS: Record<OccupancyLevel, string> = { normal: "bg-meter-normal", warning: "bg-meter-warning", critical: "bg-destructive" };

/** 每个会话都有上下文，只是数字要等第一步完成：一直有内容，没有数字时写占位，不等它到了再把卡片插进来。 */
export function useContextHasContent(): boolean {
  return true;
}

/** 折叠时标题行右侧：百分比加一枚胶囊形占用条（填充与外框之间留一圈）；窗口上限未知时只写已用量，还没有用量时写「—」（不写 0%：系统提示词与工具已经占了一部分）。 */
export function ContextSummary({ sessionId }: { sessionId: number }) {
  const context = useSessionContextUsage(sessionId);
  if (context === null) return <>—</>;
  const occupancy = contextOccupancy(context);
  if (occupancy.ratio === null) return <>{formatTokenCount(occupancy.used)}</>;
  return (
    <span className="inline-flex items-center gap-1.5">
      {formatOccupancy(occupancy.ratio)}
      <span aria-hidden="true" data-occupancy={occupancy.level} className="bg-foreground/10 inline-flex h-2.5 w-7 rounded-full p-0.5"><OccupancyFill occupancy={occupancy} ratio={occupancy.ratio} /></span>
    </span>
  );
}

export function ContextBody({ sessionId }: { sessionId: number }) {
  const context = useSessionContextUsage(sessionId);
  if (context === null) return <p className="text-muted-foreground text-xs">模型完成一步后显示，部分模型服务不提供。</p>;
  return (
    <div className="flex flex-col gap-3 text-xs tabular-nums">
      <Occupancy occupancy={contextOccupancy(context)} />
      <LastStep usage={context.usage} />
    </div>
  );
}

function OccupancyFill({ occupancy, ratio }: { occupancy: ContextOccupancy; ratio: number }) {
  return <span className={cn("h-full min-w-1.5 rounded-full transition-[width]", BAR_CLASS[occupancy.level])} style={{ width: `${Math.min(100, ratio * 100)}%` }} />;
}

function Occupancy({ occupancy }: { occupancy: ContextOccupancy }) {
  const { used, total, ratio, level } = occupancy;
  if (total === null || ratio === null) {
    return <p>已用 {formatTokenCount(used)}</p>;
  }
  const percent = formatOccupancy(ratio);
  const rest = total - used;
  const restText = rest >= 0 ? `剩余 ${formatTokenCount(rest)}` : `超出 ${formatTokenCount(-rest)}`;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="flex items-baseline justify-between gap-2">
        <span className="text-sm">已用 {percent}</span>
        <span className="text-muted-foreground">{formatTokenCount(used)} / {formatTokenCount(total)}</span>
      </p>
      <div
        role="progressbar"
        aria-label="上下文占用"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.min(100, Math.round(ratio * 100))}
        aria-valuetext={`已用 ${percent}，${restText}`}
        className="bg-foreground/10 flex h-1.5 overflow-hidden rounded-full"
      >
        <OccupancyFill occupancy={occupancy} ratio={ratio} />
      </div>
      <p className="text-muted-foreground">{restText}{level === "critical" && "，接近上限，装不下时运行会失败"}</p>
    </div>
  );
}

function LastStep({ usage }: { usage: TokenUsage }) {
  const hitRate = cacheHitRate(usage);
  const rows: [string, number | null, string?][] = [
    ["输入", usage.input_tokens],
    ["缓存命中", usage.cache_hit_tokens, hitRate === null ? undefined : `${hitRate.toFixed(1)}%`],
    ["缓存写入", usage.cache_write_tokens],
    ["输出", usage.output_tokens],
    ["其中推理", usage.reasoning_tokens],
  ];
  return (
    <dl className="flex flex-col gap-1">
      {rows.map(([label, count, note]) => count === null ? null : (
        <div key={label} className="flex items-baseline justify-between gap-2">
          <dt className="text-muted-foreground">{label}</dt>
          <dd>{note && <span className="text-muted-foreground mr-2">{note}</span>}{formatTokenCount(count)}</dd>
        </div>
      ))}
    </dl>
  );
}
