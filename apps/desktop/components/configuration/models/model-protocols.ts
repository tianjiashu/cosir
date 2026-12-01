import type { ModelCapabilities, ModelConfigFields, ModelEndpoint, ModelProtocol } from "@/lib/api/model-connections";
import type { ReasoningEffort } from "@/lib/model/reasoning-effort";

/**
 * 两种接口协议在配置页上只差显示名与地址：表单、模型能力（发现到的只做预填、可改、可手填模型名）与必填规则完全
 * 一致。Anthropic 协议也用来接兼容它的第三方地址，所以不按「官方接口」特殊对待，只在新建时预填官方地址。
 */
type ModelProtocolTraits = {
  label: string;
  /** 新建连接时预填的地址（用户可改）；空串表示没有通用地址。 */
  defaultBaseUrl: string;
  baseUrlPlaceholder: string;
};

export const MODEL_PROTOCOLS: Record<ModelProtocol, ModelProtocolTraits> = {
  openai: { label: "OpenAI", defaultBaseUrl: "", baseUrlPlaceholder: "https://api.example.com/v1" },
  anthropic: { label: "Anthropic", defaultBaseUrl: "https://api.anthropic.com", baseUrlPlaceholder: "https://api.example.com/anthropic" },
};

/** 地址与 Key 是否都已填写（发现模型与保存共用这一条，后端的同一规则在 `require_endpoint`）。 */
export function endpointComplete({ base_url, api_key }: Pick<ModelEndpoint, "base_url" | "api_key">): boolean {
  return Boolean(base_url.trim()) && Boolean(api_key.trim());
}

/** 协议选择的选项，顺序即显示顺序。 */
export const MODEL_PROTOCOL_OPTIONS = (Object.keys(MODEL_PROTOCOLS) as ModelProtocol[]).map(
  (value) => ({ value, label: MODEL_PROTOCOLS[value].label }),
);

/**
 * 提交给后端的模型字段（新建连接、追加模型与探活共用）：手上有档位（发现接口报的，或已保存的）就带上，
 * 没有就不带，由后端写入固定档位。
 */
export function modelConfigFields(
  model: ModelCapabilities & { model_name: string; effort_levels?: readonly ReasoningEffort[] | null },
): ModelConfigFields {
  return {
    model_name: model.model_name,
    context_window_k: model.context_window_k,
    supports_image: model.supports_image,
    ...(model.effort_levels ? { effort_levels: [...model.effort_levels] } : {}),
  };
}
