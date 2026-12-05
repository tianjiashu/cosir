import { useMemo } from "react";
import { useStore } from "zustand";

import { MarkdownEditor } from "@/components/markdown-editor/markdown-editor";
import { ModelAvailability } from "@/components/model/model-availability";
import {
  ModelSelectorContent,
  ModelSelectorList,
  ModelSelectorRoot,
  ModelSelectorSearch,
  ModelSelectorTrigger,
  ModelSelectorValue,
  type ModelOption,
} from "@/components/model/model-selector";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import type { ConfigurationScope } from "@/lib/api/configuration-scope";
import type { AgentEditorSession } from "@/lib/agent-editor/agent-editor-session";
import { catalogModelOption, modelOptionId, unknownModelName, useModelCatalog, type ModelCatalogModel } from "@/lib/model/catalog";
import type { ModelSettingsForm } from "@/lib/agent-editor/model-settings-form";
import { REASONING_EFFORT_VALUES, reasoningEffortOptions } from "@/lib/model/reasoning-effort";

/** 子 Agent 仍不可授予交互终端会话、配置生成、向用户提问和回复呈现的能力（都要在用户能操作的界面里才用得了）。 */
const NON_ASSIGNABLE_TOOL_GROUPS = new Set(["交互终端工具", "配置工具", "提问工具", "回复呈现工具"]);

const NO_AGENT_MODEL = "__agent_model_default__";

function toAgentModelOption(model: ModelCatalogModel): ModelOption {
  return { ...catalogModelOption(model), triggerName: model.label };
}

function AgentModelSelector({
  modelConfigId,
  onChange,
}: {
  modelConfigId: string | null;
  onChange: (modelConfigId: string | null) => void;
}) {
  const { catalog, status, retry } = useModelCatalog();
  const modelOptions = useMemo(() => {
    const options: ModelOption[] = [
      { id: NO_AGENT_MODEL, name: "默认", description: "继承主 Agent" },
      ...(catalog?.models.map(toAgentModelOption) ?? []),
    ];
    if (modelConfigId === null) return options;
    const currentModelId = modelOptionId(modelConfigId);
    if (options.some((option) => option.id === currentModelId)) return options;
    return [
      ...options,
      { id: currentModelId, name: unknownModelName(modelConfigId), description: "当前配置（目录中不可用）" },
    ];
  }, [catalog?.models, modelConfigId]);

  const selectedId = modelConfigId !== null ? modelOptionId(modelConfigId) : NO_AGENT_MODEL;
  return (
    <ModelAvailability
      variant="field"
      status={status}
      modelCount={catalog?.models.length ?? 0}
      onRetry={retry}
    >
      <ModelSelectorRoot
        models={modelOptions}
        value={selectedId}
        onValueChange={(nextId) => {
          if (nextId === NO_AGENT_MODEL) {
            onChange(null);
            return;
          }
          const selected = catalog?.models.find((model) => model.optionId === nextId);
          if (selected) onChange(selected.modelConfigId);
        }}
      >
        <ModelSelectorTrigger variant="outline" className="w-full max-w-none justify-between" aria-label="选择模型">
          <ModelSelectorValue placeholder="不覆盖" showEffort={false} />
        </ModelSelectorTrigger>
        <ModelSelectorContent searchable className="w-80">
          <ModelSelectorSearch placeholder="搜索模型…" />
          <ModelSelectorList />
        </ModelSelectorContent>
      </ModelSelectorRoot>
    </ModelAvailability>
  );
}

function ModelSettingsEditor({
  value,
  onChange,
}: {
  value: ModelSettingsForm;
  onChange: (value: ModelSettingsForm) => void;
}) {
  const setField = <K extends keyof ModelSettingsForm>(field: K, nextValue: ModelSettingsForm[K]) => {
    onChange({ ...value, [field]: nextValue });
  };
  return (
    <div className="border-border/70 bg-muted/20 space-y-3 rounded-xl border p-3">
      <p className="text-sm font-medium">模型参数</p>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">温度</span>
          <Input type="number" min="0" step="0.1" value={value.temperature} placeholder="不覆盖" onChange={(event) => setField("temperature", event.target.value)} />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">Top P</span>
          <Input type="number" min="0" max="1" step="0.05" value={value.top_p} placeholder="不覆盖" onChange={(event) => setField("top_p", event.target.value)} />
        </label>
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">最大输出 Token</span>
          <Input type="number" min="1" step="1" value={value.max_tokens} placeholder="不覆盖" onChange={(event) => setField("max_tokens", event.target.value)} />
        </label>
      </div>
      <p className="text-muted-foreground/70 text-xs">温度、Top P 仅 OpenAI 协议的模型生效。</p>
      <div className="grid gap-1">
        <label className="space-y-1 text-xs">
          <span className="text-muted-foreground">推理强度</span>
          <NativeSelect value={value.reasoning_effort} onChange={(event) => setField("reasoning_effort", event.target.value)}>
            <option value="">跟随默认</option>
            {reasoningEffortOptions(REASONING_EFFORT_VALUES).map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
          </NativeSelect>
        </label>
        <p className="text-muted-foreground/70 text-xs">所选模型没有这一档时取最接近的。</p>
      </div>
    </div>
  );
}


/**
 * 子 Agent 配置的字段表单：配置页编辑器与配置提议审阅的草稿共用。只渲染与提交编辑意图，
 * working copy、未保存判定与保存都归 `AgentEditorSession`；保存后 Agent ID 与保存范围锁定。
 * 布局按容器宽度响应，窄的停靠区与宽配置页使用同一份表单。
 */
export function AgentConfigurationForm({
  session,
  toolGroups,
  scopeEditable = false,
}: {
  session: AgentEditorSession;
  toolGroups: string[];
  /** 提议审阅的草稿可选择保存到工作区或系统级；配置页的范围由所在页面决定。 */
  scopeEditable?: boolean;
}) {
  const form = useStore(session.store, (state) => state.form);
  const scope = useStore(session.store, (state) => state.scope);
  const identityLocked = useStore(session.store, (state) => state.savedAgentId !== null);
  const saving = useStore(session.store, (state) => state.saving);
  const setField = session.setField;
  return (
    <div className="@container space-y-5">
      {scopeEditable && (
        <label className="block space-y-1.5 text-sm"><span className="text-muted-foreground">保存范围</span><NativeSelect value={scope} disabled={identityLocked || saving} onChange={(event) => session.setScope(event.target.value as ConfigurationScope)}><option value="workspace">当前工作区</option><option value="system">系统级</option></NativeSelect></label>
      )}
      <div className="grid gap-4 @md:grid-cols-2">
        <label className="space-y-1.5 text-sm"><span className="text-muted-foreground">Agent ID</span><Input value={form.agent_id} disabled={identityLocked || saving} onChange={(event) => setField("agent_id", event.target.value)} placeholder="主 Agent 调用时使用的 Agent ID" /></label>
        <label className="space-y-1.5 text-sm"><span className="text-muted-foreground">角色</span><Input value={form.role} onChange={(event) => setField("role", event.target.value)} placeholder="子 Agent 的身份定义" /></label>
      </div>
      <label className="block space-y-1.5 text-sm"><span className="text-muted-foreground">描述</span><Textarea className="h-24 min-h-24 max-h-24 resize-none overflow-y-auto" value={form.description} onChange={(event) => setField("description", event.target.value)} placeholder="向主 Agent 说明这个子 Agent 负责什么" /></label>
      <div className="space-y-1.5 text-sm">
        <span className="text-muted-foreground">系统提示词</span>
        <div className="h-80">
          <MarkdownEditor
            value={form.system_prompt}
            onChange={(value) => setField("system_prompt", value)}
            placeholder="定义该子 Agent 的边界、工作方式与输出要求…"
            ariaLabel="子 Agent 系统提示词编辑器"
          />
        </div>
      </div>
      <div className="grid gap-4 @md:grid-cols-3">
        <label className="space-y-1.5 text-sm"><span className="text-muted-foreground">最大步数</span><Input type="number" min={1} max={10000} value={form.max_steps} onChange={(event) => setField("max_steps", event.target.value)} /></label>
        <div className="space-y-1.5 text-sm @md:col-span-2"><span className="text-muted-foreground">模型 <span className="text-muted-foreground/60">（可选）</span></span><AgentModelSelector modelConfigId={form.model_config_id} onChange={(modelConfigId) => setField("model_config_id", modelConfigId)} /></div>
      </div>
      <div className="grid gap-4 @3xl:grid-cols-2">
        <div className="space-y-1.5 text-sm">
          <span className="text-muted-foreground">允许的工具组</span>
          <div className="border-border/70 bg-muted/20 grid gap-2 rounded-xl border p-3 @md:grid-cols-2">
            {toolGroups.map((group) => {
              const locked = NON_ASSIGNABLE_TOOL_GROUPS.has(group);
              return (
                <label
                  key={group}
                  title={locked ? "子 Agent 不可授予该工具组" : undefined}
                  className={`border-border/70 flex items-center gap-2 rounded-lg border px-3 py-2 transition-colors ${locked ? "bg-muted/40 text-muted-foreground cursor-not-allowed" : "bg-background hover:bg-muted/50 cursor-pointer"}`}
                >
                  <Checkbox
                    aria-label={group}
                    checked={form.allowed_tool_groups.includes(group)}
                    disabled={locked}
                    onChange={(event) => setField("allowed_tool_groups", event.target.checked
                      ? [...form.allowed_tool_groups, group]
                      : form.allowed_tool_groups.filter((item) => item !== group))}
                  />
                  <span className="min-w-0 flex-1 truncate">{group}</span>
                </label>
              );
            })}
          </div>
        </div>
        <ModelSettingsEditor value={form.model_settings} onChange={(value) => setField("model_settings", value)} />
      </div>
    </div>
  );
}
