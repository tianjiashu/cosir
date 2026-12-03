import { SparklesIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { useAskCosir } from "@/lib/configuration/ask-cosir";

/**
 * 配置页把用户引到 Agent 的入口：打开工作区的新会话、预填输入框并聚焦（不发送）。文案与预填都来自 `lib/configuration/ask-cosir.ts`。
 * `inline` 是列表行里的文字按钮（「让 Cosir 排查」），默认是页头的次要按钮。
 */
export function AskCosirButton({ label, prompt, workspaceId, inline = false }: {
  label: string;
  prompt: string;
  /** 当前工作区；系统配置页为 null，取最近使用的工作区。 */
  workspaceId: number | null;
  inline?: boolean;
}) {
  const ask = useAskCosir();
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try {
      await ask(prompt, workspaceId);
    } finally {
      setOpening(false);
    }
  };
  return (
    <Button type="button" variant={inline ? "ghost" : "outline"} size={inline ? "xs" : "sm"} disabled={opening} aria-busy={opening} onClick={() => void open()}>
      {!inline && <SparklesIcon aria-hidden="true" />}
      {label}
    </Button>
  );
}
