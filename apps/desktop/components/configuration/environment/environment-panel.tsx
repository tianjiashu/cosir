import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2Icon, SaveIcon } from "lucide-react";

import { EnvironmentForm } from "@/components/configuration/environment/environment-form";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ErrorState, LoadingState } from "@/components/ui/state-panel";
import {
  getEnvironmentConfiguration,
  type EnvironmentField,
  type EnvironmentGroup,
  updateEnvironmentConfiguration,
} from "@/lib/api/configuration";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { useFieldEdits } from "@/lib/form/use-field-edits";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { queryKeys } from "@/lib/query/query-keys";
import { useUnsavedChanges } from "@/lib/unsaved-changes";

type EnvironmentChanges = Parameters<typeof updateEnvironmentConfiguration>[0];

/** 服务端字段值到表单值：密钥永不回显（留空表示不变）。 */
function environmentFormValues(groups: EnvironmentGroup[]): Record<string, string | boolean> {
  return Object.fromEntries(groups.flatMap((group) => group.fields).map((field) => [
    field.name,
    field.secret ? "" : field.type === "boolean" ? Boolean(field.value) : String(field.value ?? ""),
  ]));
}

/**
 * 一个有改动的字段要提交的操作。密钥的表单基准是空串，所以「输入后又删空」不会走到这里；
 * 清除密钥是显式操作，由 `clearSecret` 表达，不靠值推断。
 */
function environmentChange(field: EnvironmentField, value: string | boolean, clearSecret: boolean): EnvironmentChanges[string] {
  if (clearSecret || (field.type !== "boolean" && value === "" && field.clearable)) return { operation: "clear" };
  return { operation: "replace", value };
}

/** 系统配置的「环境变量」标签：读取白名单字段，交给编辑副本。 */
export function EnvironmentPanel() {
  // 保存成功后换 key 重新挂载编辑副本：改动记录随之清空，不在后续重读时盖住外部改动。
  const [saved, setSaved] = useState(0);
  const query = useQuery({
    queryKey: queryKeys.environment(),
    queryFn: ({ signal }) => getEnvironmentConfiguration({ signal }),
  });
  if (!query.data) {
    return query.isError
      ? <ErrorState className="my-10" message={userErrorMessage(query.error, "读取环境变量失败")} onRetry={() => void query.refetch()} retryLabel="重新读取" />
      : <LoadingState label="正在读取系统配置…" />;
  }
  return <EnvironmentEditor key={saved} groups={query.data.groups} onSaved={() => setSaved((count) => count + 1)} />;
}

/**
 * 环境变量编辑副本：值经 `useFieldEdits` 只记用户改过的字段、与服务端比较得出改动（改回原值即不算改动），
 * 待清除的密钥另记在 `clearSecrets`（密钥不回显，清除无法用值表达）。保存只提交这两者。
 */
function EnvironmentEditor({ groups, onSaved }: { groups: EnvironmentGroup[]; onSaved: () => void }) {
  const queryClient = useQueryClient();
  const form = useFieldEdits(useMemo(() => environmentFormValues(groups), [groups]));
  const [clearSecrets, setClearSecrets] = useState<ReadonlySet<string>>(() => new Set());
  const fields = new Map(groups.flatMap((group) => group.fields).map((field) => [field.name, field]));
  // 后端换代后字段可能已下线：不提交未知字段。
  const changes: EnvironmentChanges = Object.fromEntries(
    [...new Set([...Object.keys(form.changes), ...clearSecrets])].flatMap((name) => {
      const field = fields.get(name);
      return field ? [[name, environmentChange(field, form.values[name], clearSecrets.has(name))]] : [];
    }),
  );
  const dirtyCount = Object.keys(changes).length;
  useUnsavedChanges("环境变量", dirtyCount > 0);

  const mutation = useMutation({
    mutationFn: updateEnvironmentConfiguration,
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.environment(), result);
      onSaved();
      notify.success("环境变量已保存");
    },
    onError: (error, submitted) => {
      void frontendLog("ERROR", "environment_configuration_save_failed", "保存环境变量失败", {
        data: { fields: Object.keys(submitted) },
        error,
      });
    },
  });

  const edit = (field: EnvironmentField, value: string | boolean) => {
    form.edit({ ...form.values, [field.name]: value });
    if (mutation.isError) mutation.reset();
  };

  const forgetClear = (name: string) => setClearSecrets((current) => {
    const next = new Set(current);
    next.delete(name);
    return next;
  });

  return (
    <div className="space-y-4">
      <div className="bg-background/95 border-border/70 sticky top-0 z-sticky -mx-2 flex flex-wrap items-center justify-between gap-3 border-b px-2 py-3 backdrop-blur-sm">
        <div>
          <h2 className="font-medium">环境变量</h2>
          <p className="text-muted-foreground mt-1 text-xs">管理本机 Agent 的运行环境配置。</p>
        </div>
        <Button onClick={() => mutation.mutate(changes)} disabled={mutation.isPending || dirtyCount === 0}>
          {mutation.isPending ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}保存变量{dirtyCount > 0 ? `（${dirtyCount}）` : ""}
        </Button>
      </div>
      {mutation.isError && <Alert tone="destructive">{userErrorMessage(mutation.error, "保存环境变量失败")}</Alert>}
      {/* 保存期间锁定表单，避免请求进行中的改动在成功后被一并清空。 */}
      <fieldset disabled={mutation.isPending} className="m-0 min-w-0 border-0 p-0">
        <EnvironmentForm
          groups={groups}
          values={form.values}
          onChange={(field, value) => {
            edit(field, value);
            forgetClear(field.name);
          }}
          onToggle={(field) => edit(field, form.values[field.name] !== true)}
          onClear={(field) => {
            edit(field, "");
            setClearSecrets((current) => new Set(current).add(field.name));
          }}
          pendingClears={clearSecrets}
          // 清除时输入框已置空、与服务端基准相同，撤销只需去掉「将清除」标记。
          onUndoClear={(field) => forgetClear(field.name)}
        />
      </fieldset>
    </div>
  );
}
