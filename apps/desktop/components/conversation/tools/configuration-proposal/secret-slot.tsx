import { EyeIcon, EyeOffIcon, LockIcon } from "lucide-react";
import { useId, useState, type KeyboardEvent } from "react";

import { useWebOnlyLinkOpener } from "@/components/links/use-open-link";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { SecretSlot } from "@/lib/configuration-proposal/proposal-display";
import { setSecretReplacing, setSecretValue, useProposalDraft } from "@/lib/configuration-proposal/proposal-draft-store";
import { contextTargetRef } from "@/lib/context-menu/context-targets";

/** 密钥槽下面固定的一句（设计 3.3）：值去了哪里、谁看得到。 */
const SECRET_PRIVACY_NOTE = "只保存在这台电脑上，Cosir 和模型都看不到。";

/**
 * 一个密钥槽：标签、提示、「去哪里获取」、密码框与显示切换。值只进内存里的提议草稿（`proposal-draft-store`），随「应用」一起
 * 交给后端写入，不进对话、日志或 localStorage。已有同名变量时默认「使用已有的值」，点「替换」才出现输入框。
 *
 * 对话卡与审阅共用；`onSubmit` 是焦点在输入框里按回车（等于点主按钮），调用方决定此刻能不能提交。
 */
export function SecretSlotField({ sessionId, toolCallId, slot, disabled = false, onSubmit }: {
  sessionId: number;
  toolCallId: string;
  slot: SecretSlot;
  disabled?: boolean;
  onSubmit?: () => void;
}) {
  const draft = useProposalDraft(sessionId, toolCallId);
  const [visible, setVisible] = useState(false);
  const inputId = useId();
  const hintId = useId();
  const opener = useWebOnlyLinkOpener("tool");
  const replacing = draft.replacing.includes(slot.id);
  const editing = !slot.configured || replacing;
  const help = slot.help_url ? opener.resolve(slot.help_url) : null;

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing || !onSubmit) return;
    event.preventDefault();
    onSubmit();
  };

  return (
    <div data-slot="secret-slot" className="flex min-w-0 flex-col gap-1.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <label htmlFor={inputId} className="text-foreground text-2sm font-medium">{slot.label}</label>
        {slot.hint && <span id={hintId} className="text-muted-foreground text-xs">{slot.hint}</span>}
        {help && (
          <button ref={contextTargetRef({ kind: "link", target: help })} type="button" className="text-(--link) focus-ring rounded-sm text-xs hover:underline" onClick={(event) => opener.open(help, event.currentTarget)}>
            去哪里获取 ↗
          </button>
        )}
      </div>
      {editing ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <div className="relative max-w-md min-w-0 flex-1">
            <Input
              id={inputId}
              type={visible ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              aria-describedby={slot.hint ? hintId : undefined}
              disabled={disabled}
              value={draft.secrets[slot.id] ?? ""}
              placeholder={slot.configured ? "填入新的值" : undefined}
              onChange={(event) => setSecretValue(sessionId, toolCallId, slot.id, event.target.value)}
              onKeyDown={onKeyDown}
              className="pr-8 font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="absolute top-1/2 right-1 -translate-y-1/2"
              aria-label={visible ? `隐藏${slot.label}` : `显示${slot.label}`}
              aria-pressed={visible}
              onClick={() => setVisible(!visible)}
            >
              {visible ? <EyeOffIcon /> : <EyeIcon />}
            </Button>
          </div>
          {slot.configured && (
            <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={() => setSecretReplacing(sessionId, toolCallId, slot.id, false)}>
              改用已有的值
            </Button>
          )}
        </div>
      ) : (
        <div className="flex items-center gap-2 text-2sm">
          <span id={inputId} className="text-muted-foreground">使用已有的值</span>
          <Button type="button" variant="ghost" size="xs" disabled={disabled} aria-label={`替换${slot.label}`} onClick={() => setSecretReplacing(sessionId, toolCallId, slot.id, true)}>
            替换
          </Button>
        </div>
      )}
      <p className="text-muted-foreground flex items-center gap-1 text-xs">
        <LockIcon className="size-3 shrink-0" aria-hidden="true" />
        {SECRET_PRIVACY_NOTE}
      </p>
    </div>
  );
}
