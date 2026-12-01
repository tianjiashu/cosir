import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  addModelConfigs,
  createModelConnection,
  type ModelCapabilities,
  type ModelConfigFields,
  type ModelConnection,
  type ModelConnectionFields,
  type ModelEndpoint,
  type ModelProtocol,
} from "@/lib/api/model-connections";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { queryKeys } from "@/lib/query/query-keys";
import { confirmDiscardUnsaved, useUnsavedChanges } from "@/lib/unsaved-changes";
import { useUnmountSignal } from "@/hooks/use-unmount-signal";
import { ConnectionFields, connectionFieldsComplete } from "./connection-fields";
import { capabilitiesValid } from "./model-capability-fields";
import { newModelDraft, type ModelDraft } from "./model-draft";
import { ModelDraftList } from "./model-draft-list";
import { ModelPicker } from "./model-picker";
import { MODEL_PROTOCOL_OPTIONS, MODEL_PROTOCOLS } from "./model-protocols";
import { testModelDrafts } from "./test-model-drafts";
import { useModelDiscovery } from "./use-model-discovery";

const DEFAULT_PROTOCOL: ModelProtocol = "openai";

/** 新建连接时某个协议的初始字段：只有地址可能预填（Anthropic 的官方地址）。 */
function initialFields(protocol: ModelProtocol): ModelConnectionFields {
  return { name: "", base_url: MODEL_PROTOCOLS[protocol].defaultBaseUrl, api_key: "" };
}

/**
 * 一次添加多个模型的编辑卡：新建连接（`connection` 不传）或给已有连接追加模型。
 *
 * 新建时第一项选接口协议，它只决定用哪种协议去连、预填哪个地址（`MODEL_PROTOCOLS`），表单与规则不分协议。
 * 切换协议时已选的草稿作废（它们的能力属于原协议的发现结果），发现结果随之重拉；地址还是预填值时跟着换，
 * 用户改过的不动。已有连接的协议不可改。
 *
 * 只有一个提交动作「测试并保存」：逐个探活（进度逐行显示），通过的一次写入，失败的留在卡里写明原因，
 * 改完可再提交——「测试通过才能保存」按模型把关，单个失败不拖累其余。新建连接时首次保存即建出连接，
 * 之后协议与连接字段锁定，再提交的模型追加到这个连接下。全部保存后卡片关闭。测试途中卡片被关掉（离开页面并
 * 确认放弃）时探活随之中止、不再写入。
 */
export function AddModelsEditor({ connection, onClose }: { connection?: ModelConnection; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [draftProtocol, setDraftProtocol] = useState<ModelProtocol>(DEFAULT_PROTOCOL);
  const [fields, setFields] = useState<ModelConnectionFields>(() => initialFields(DEFAULT_PROTOCOL));
  const [createdId, setCreatedId] = useState<string | null>(null);
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const [drafts, setDrafts] = useState<ModelDraft[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lifetime = useUnmountSignal();

  const creating = connection === undefined;
  const protocol = connection?.protocol ?? draftProtocol;
  const endpoint: ModelEndpoint = { protocol, base_url: (connection ?? fields).base_url, api_key: (connection ?? fields).api_key };
  const { discovery, retry } = useModelDiscovery(endpoint);
  const existing = new Set([...(connection?.models.map((model) => model.model_name) ?? []), ...saved]);
  const selected = new Set(drafts.map((draft) => draft.fields.model_name));
  const pristine = initialFields(protocol);
  const fieldsTouched = creating && createdId === null
    && (Boolean(fields.name.trim() || fields.api_key.trim()) || fields.base_url.trim() !== pristine.base_url);
  useUnsavedChanges(creating ? "新建模型连接" : "添加模型", drafts.length > 0 || fieldsTouched);

  // 缺什么从表单本身看得出（字段有标签、右栏写着「勾选左侧模型」），只放进按钮的悬停提示；
  // 能力填错在行上看不出来，单独写在按钮旁。
  const incomplete = creating && !connectionFieldsComplete(fields)
    ? "填写连接名称、地址和 Key"
    : drafts.length === 0
      ? "至少选择一个模型"
      : null;
  const invalid = drafts.some((draft) => !capabilitiesValid(draft.fields)) ? "上下文窗口需为正整数" : null;
  const blocker = incomplete ?? invalid;

  const switchProtocol = (next: ModelProtocol) => {
    if (next === protocol) return;
    setDraftProtocol(next);
    setDrafts([]);
    setError(null);
    setFields((current) => (current.base_url.trim() === pristine.base_url ? { ...current, base_url: MODEL_PROTOCOLS[next].defaultBaseUrl } : current));
  };
  const pick = (next: Set<string>) => {
    const discovered = discovery.status === "ready" ? discovery.models : [];
    setDrafts((current) => [
      ...current.filter((draft) => next.has(draft.fields.model_name)),
      ...[...next]
        .filter((name) => !current.some((draft) => draft.fields.model_name === name))
        .map((name) => newModelDraft(name, discovered.find((model) => model.model_name === name))),
    ]);
  };
  const edit = (modelName: string, capabilities: ModelCapabilities) => {
    setDrafts((current) => current.map((draft) => (
      draft.fields.model_name === modelName ? { ...draft, fields: { ...draft.fields, ...capabilities }, test: { kind: "idle" } } : draft
    )));
  };

  const save = async (models: ModelConfigFields[]) => {
    const connectionId = connection?.connection_id ?? createdId;
    if (connectionId !== null) {
      await addModelConfigs(connectionId, models);
      return;
    }
    // 首尾空白由后端请求边界统一清洗。
    const created = await createModelConnection({ ...fields, protocol, models });
    setCreatedId(created.connection_id);
  };

  const submit = async () => {
    if (blocker || busy) return;
    setBusy(true);
    setError(null);
    const signal = lifetime();
    const passed = await testModelDrafts(endpoint, drafts.map((draft) => draft.fields), (name, test) => {
      setDrafts((current) => current.map((draft) => (draft.fields.model_name === name ? { ...draft, test } : draft)));
    }, signal);
    if (signal.aborted) return;
    if (passed.length === 0) {
      setError("没有模型通过测试，请检查连接信息或模型设置后重试");
      setBusy(false);
      return;
    }
    try {
      await save(passed);
    } catch (cause) {
      setError(userErrorMessage(cause, "保存失败，请重试"));
      void frontendLog("ERROR", "model_configs_save_failed", "保存模型失败", {
        data: { connectionId: connection?.connection_id ?? createdId, protocol, models: passed.map((model) => model.model_name) },
        error: cause,
      });
      setBusy(false);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.modelConnections() });
    const passedNames = new Set(passed.map((model) => model.model_name));
    const remaining = drafts.length - passed.length;
    setDrafts((current) => current.filter((draft) => !passedNames.has(draft.fields.model_name)));
    setSaved((current) => new Set([...current, ...passedNames]));
    setBusy(false);
    if (remaining === 0) {
      notify.success(`已添加 ${passed.length} 个模型`);
      onClose();
    } else {
      notify.success(`已添加 ${passed.length} 个模型`, { description: `${remaining} 个未通过测试，已保留在编辑卡里` });
    }
  };

  const cancel = async () => {
    if (await confirmDiscardUnsaved()) onClose();
  };

  const title = creating ? "添加连接" : `给「${connection.name}」添加模型`;
  const locked = busy || createdId !== null;
  return (
    <section aria-label={title} className="border-border bg-card grid min-w-0 gap-4 rounded-lg border p-4">
      <h3 className="text-sm font-medium">{title}</h3>
      {creating && (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center gap-3 text-xs">
            <span>接口协议</span>
            <SegmentedControl size="sm" aria-label="接口协议" value={protocol} options={MODEL_PROTOCOL_OPTIONS} onValueChange={switchProtocol} disabled={locked} />
          </div>
          <div className="grid gap-1.5">
            <ConnectionFields protocol={protocol} value={fields} onChange={setFields} disabled={locked} />
            {createdId !== null && <p className="text-muted-foreground text-xs">连接已创建；下面是还没保存的模型，改好后可再次提交。</p>}
          </div>
        </div>
      )}
      <div className="grid min-w-0 gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {/* 换协议即换一份目录：搜索词、手动输入与连选锚点不带过去。 */}
        <ModelPicker key={protocol} discovery={discovery} onRetry={retry} selected={selected} existing={existing} onChange={pick} disabled={busy} />
        <ModelDraftList
          drafts={drafts}
          onChange={edit}
          onRemove={(name) => setDrafts((current) => current.filter((draft) => draft.fields.model_name !== name))}
          disabled={busy}
        />
      </div>
      {error && <Alert tone="destructive">{error}</Alert>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {invalid && <span className="text-destructive mr-auto text-xs">{invalid}</span>}
        <Button variant="ghost" disabled={busy} onClick={() => void cancel()}>取消</Button>
        {/* 禁用的按钮不触发悬停，提示挂在外层。 */}
        <span title={incomplete ?? undefined}>
          <Button disabled={busy || blocker !== null} onClick={() => void submit()}>
            {busy && <Loader2Icon className="animate-spin" />}
            {drafts.length > 0 ? `测试并保存 ${drafts.length} 个模型` : "测试并保存"}
          </Button>
        </span>
      </div>
    </section>
  );
}
