import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Loader2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { updateModelConfig, type ModelConfig, type ModelConnection } from "@/lib/api/model-connections";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { queryKeys } from "@/lib/query/query-keys";
import { useFieldEdits } from "@/lib/form/use-field-edits";
import { confirmDiscardUnsaved, useUnsavedChanges } from "@/lib/unsaved-changes";
import { useUnmountSignal } from "@/hooks/use-unmount-signal";
import { capabilitiesValid, ImageInputHint, ModelCapabilityFields, pickCapabilities } from "./model-capability-fields";
import { modelConfigFields } from "./model-protocols";
import { testModel } from "./test-model-drafts";
import { VendorMessage } from "./vendor-message";

/**
 * 在模型行里展开，改上下文窗口与「图片输入」；与新增一样「测试通过才能保存」，保存前探活一次。
 * 两种协议的连接都可用。推理强度档位不在这里编辑。
 * 模型名不可改（改名会让引用它的对话与 Agent 悄悄换模型），换模型请新增后删除旧的。
 *
 * 只提交改过的字段（`useFieldEdits`）：外部改过的另一项在列表重新读取后保留，不被这次保存改回去。
 * 测试途中编辑器被关掉时探活随之中止、不再写入。
 */
export function ModelCapabilitiesEditor({ connection, model, onClose }: { connection: ModelConnection; model: ModelConfig; onClose: () => void }) {
  const queryClient = useQueryClient();
  const { values: capabilities, changes, dirty, edit } = useFieldEdits(pickCapabilities(model));
  const lifetime = useUnmountSignal();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; vendorMessage: string | null } | null>(null);
  useUnsavedChanges(`模型「${model.model_name}」`, dirty);

  const save = async () => {
    if (!dirty || !capabilitiesValid(capabilities) || busy) return;
    setBusy(true);
    setError(null);
    const signal = lifetime();
    const test = await testModel(connection, modelConfigFields({ ...model, ...capabilities }), signal);
    if (signal.aborted) return;
    if (test.kind === "failed") {
      setError({ message: `测试未通过：${test.message}`, vendorMessage: test.vendorMessage });
      setBusy(false);
      return;
    }
    try {
      await updateModelConfig(connection.connection_id, model.model_name, changes);
    } catch (cause) {
      setError({ message: userErrorMessage(cause, "保存失败，请重试"), vendorMessage: null });
      void frontendLog("ERROR", "model_config_update_failed", "保存模型失败", { data: { configId: model.config_id }, error: cause });
      setBusy(false);
      return;
    }
    void queryClient.invalidateQueries({ queryKey: queryKeys.modelConnections() });
    notify.success("模型已保存");
    onClose();
  };

  return (
    <div className="grid gap-2">
      <ModelCapabilityFields value={capabilities} onChange={edit} disabled={busy} label={model.model_name} />
      <ImageInputHint />
      {error && (
        <div className="grid min-w-0 gap-0.5">
          <p className="text-destructive text-xs">{error.message}</p>
          {error.vendorMessage && <VendorMessage>{error.vendorMessage}</VendorMessage>}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="xs" disabled={busy} onClick={() => void confirmDiscardUnsaved().then((discard) => { if (discard) onClose(); })}>取消</Button>
        <Button size="xs" disabled={busy || !dirty || !capabilitiesValid(capabilities)} onClick={() => void save()}>
          {busy && <Loader2Icon className="animate-spin" />}测试并保存
        </Button>
      </div>
    </div>
  );
}
