import type { ModelCapabilities } from "@/lib/api/model-connections";
import type { ReasoningEffort } from "@/lib/model/reasoning-effort";

/** 上下文窗口的写法：满一千 K 且是整千时写成 `1M`、`2M`，否则 `128K`。 */
export function formatContextWindow(contextWindowK: number): string {
  return contextWindowK >= 1000 && contextWindowK % 1000 === 0 ? `${contextWindowK / 1000}M` : `${contextWindowK}K`;
}

/**
 * 一个模型能力的只读摘要：「1M · 图片 · 强度 5 档」。不能看图不写「图片」，没有强度可选不写强度。
 * 连接卡的模型行与只读能力的已选模型行共用。
 */
export function capabilitySummary(model: ModelCapabilities & { effort_levels: readonly ReasoningEffort[] }): string {
  return [
    formatContextWindow(model.context_window_k),
    ...(model.supports_image ? ["图片"] : []),
    ...(model.effort_levels.length > 0 ? [`强度 ${model.effort_levels.length} 档`] : []),
  ].join(" · ");
}
