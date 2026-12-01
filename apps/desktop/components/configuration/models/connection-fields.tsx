import { useState } from "react";
import { EyeIcon, EyeOffIcon } from "lucide-react";

import { Input } from "@/components/ui/input";
import type { ModelConnectionFields, ModelProtocol } from "@/lib/api/model-connections";
import { endpointComplete, MODEL_PROTOCOLS } from "./model-protocols";

/**
 * 连接的名称、地址与 Key；新建连接与编辑连接共用，三项都必填。地址的占位文字按协议给，Key 默认密码态，可切换显示。
 */
export function ConnectionFields({
  protocol,
  value,
  onChange,
  disabled = false,
}: {
  protocol: ModelProtocol;
  value: ModelConnectionFields;
  onChange: (next: ModelConnectionFields) => void;
  disabled?: boolean;
}) {
  const [showKey, setShowKey] = useState(false);
  return (
    <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_minmax(0,1.6fr)]">
      <label className="grid min-w-0 gap-1 text-xs">
        连接名称
        <Input value={value.name} disabled={disabled} placeholder="例如：DeepSeek" onChange={(event) => onChange({ ...value, name: event.target.value })} />
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        API Base URL
        <Input value={value.base_url} disabled={disabled} placeholder={MODEL_PROTOCOLS[protocol].baseUrlPlaceholder} onChange={(event) => onChange({ ...value, base_url: event.target.value })} />
      </label>
      <label className="grid min-w-0 gap-1 text-xs">
        API Key
        <div className="relative min-w-0">
          <Input
            type={showKey ? "text" : "password"}
            className="pr-9"
            value={value.api_key}
            disabled={disabled}
            placeholder="sk-…"
            onChange={(event) => onChange({ ...value, api_key: event.target.value })}
          />
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground absolute inset-y-0 right-0 inline-flex w-8 items-center justify-center"
            onClick={() => setShowKey((visible) => !visible)}
            aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
          >
            {showKey ? <EyeOffIcon className="size-4" /> : <EyeIcon className="size-4" />}
          </button>
        </div>
      </label>
    </div>
  );
}

/** 连接字段是否都已填写（名称，加上 `endpointComplete` 的地址与 Key）。 */
export function connectionFieldsComplete(value: ModelConnectionFields): boolean {
  return Boolean(value.name.trim()) && endpointComplete(value);
}
