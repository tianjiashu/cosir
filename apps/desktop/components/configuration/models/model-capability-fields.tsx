import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import type { ModelCapabilities } from "@/lib/api/model-connections";
import { cn } from "@/lib/utils";

/** 接口给不出能力时新行的默认值：图片输入由用户声明，默认不勾。 */
export const DEFAULT_CAPABILITIES: ModelCapabilities = {
  context_window_k: 128,
  supports_image: false,
};

const IMAGE_INPUT_HINT = "模型能看图片时勾选「图片输入」；不勾时带图的消息会被拦下，工具产出的图片换成文字说明。";

export function capabilitiesValid(value: ModelCapabilities): boolean {
  return Number.isInteger(value.context_window_k) && value.context_window_k > 0;
}

export function pickCapabilities(value: ModelCapabilities): ModelCapabilities {
  return {
    context_window_k: value.context_window_k,
    supports_image: value.supports_image,
  };
}

/**
 * 一个模型可编辑的上下文窗口与「图片输入」，一行排开；已选模型行、模型编辑与「统一设置」共用。
 * 只用于能力可改的协议（OpenAI，发现接口报了的已预填）；只读的协议（Anthropic）显示摘要（`capabilitySummary`）。
 * 上下文窗口清空时记为 NaN，由 {@link capabilitiesValid} 拦下保存。
 * 「图片输入」的说明不在这里：同屏有多行时由所在界面写一次（{@link ImageInputHint}），这里只留悬停提示。
 */
export function ModelCapabilityFields({
  value,
  onChange,
  disabled = false,
  label,
}: {
  value: ModelCapabilities;
  onChange: (next: ModelCapabilities) => void;
  disabled?: boolean;
  /** 区分同屏多行的读屏名称，如模型名。 */
  label: string;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
      <label className="flex items-center gap-1.5">
        上下文
        <Input
          type="number"
          min="1"
          step="1"
          inputMode="numeric"
          aria-label={`${label} 上下文窗口（K）`}
          className={cn("h-7 w-20 px-2 text-xs", !capabilitiesValid(value) && "border-destructive")}
          value={Number.isNaN(value.context_window_k) ? "" : String(value.context_window_k)}
          disabled={disabled}
          onChange={(event) => onChange({ ...value, context_window_k: event.target.value === "" ? Number.NaN : Number(event.target.value) })}
        />
        K
      </label>
      <label className="flex items-center gap-1.5" title={IMAGE_INPUT_HINT}>
        <Checkbox
          checked={value.supports_image}
          disabled={disabled}
          aria-label={`${label} 图片输入`}
          onChange={(event) => onChange({ ...value, supports_image: event.target.checked })}
        />
        图片输入
      </label>
    </div>
  );
}

/** 「图片输入」复选框的说明：每个编辑界面写一次。 */
export function ImageInputHint() {
  return <p className="text-muted-foreground text-xs">{IMAGE_INPUT_HINT}</p>;
}
