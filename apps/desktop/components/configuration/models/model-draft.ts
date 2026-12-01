import type { DiscoveredModel, ModelConfigFields } from "@/lib/api/model-connections";
import { DEFAULT_CAPABILITIES } from "./model-capability-fields";
import { modelConfigFields } from "./model-protocols";
import type { ModelTestState } from "./test-model-drafts";

/**
 * 待保存的一个模型：`fields` 就是要提交（也是探活用）的字段，`title` 是行上显示的名字，`test` 是最近一次测试的
 * 结果——字段一改，结果作废回到 idle。
 */
export type ModelDraft = { fields: ModelConfigFields; title: string; test: ModelTestState };

/**
 * 选中一个模型时的草稿。`discovered` 是它在发现结果里的条目（手动输入的模型没有）：接口给了的能力原样采用，
 * 没给的用默认值；两者之后都可由用户改。
 */
export function newModelDraft(modelName: string, discovered: DiscoveredModel | undefined): ModelDraft {
  return {
    fields: modelConfigFields({
      model_name: modelName,
      context_window_k: discovered?.context_window_k ?? DEFAULT_CAPABILITIES.context_window_k,
      supports_image: discovered?.supports_image ?? DEFAULT_CAPABILITIES.supports_image,
      effort_levels: discovered?.effort_levels,
    }),
    title: discovered?.display_name ?? modelName,
    test: { kind: "idle" },
  };
}
