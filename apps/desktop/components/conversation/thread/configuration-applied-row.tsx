import { MessagePrimitive } from "@assistant-ui/react";
import { AlertTriangleIcon, CheckIcon } from "lucide-react";

import type { TransportConfigurationApplied } from "@/lib/assistant/contract";

/**
 * 用户应用配置提议后发出的那条用户输入（展示绑定 `configurationApplied`）：画成用户侧的一行小卡，不画成气泡——这不是用户打的字，
 * 模型读到的是正文里的逐项结局（`<configuration_applied>`），界面只要说清「你应用了什么、结果怎样」。点击滚到对应的提议卡
 * （卡片在已加载的窗口里才找得到；虚拟列表没挂着它时不动）。
 */
export function ConfigurationAppliedRow({ applied }: { applied: TransportConfigurationApplied }) {
  const parts = [`${applied.applied} 项`];
  if (applied.needsLogin > 0) parts.push(`${applied.needsLogin} 项待登录`);
  if (applied.failed === 0 && applied.needsLogin === 0) parts.push("已验证");
  const reveal = () => {
    document.querySelector(`[data-proposal-call-id="${CSS.escape(applied.toolCallId)}"]`)?.scrollIntoView({
      block: "center",
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth",
    });
  };
  return (
    <MessagePrimitive.Root data-role="user" className="flex justify-end px-2">
      <button type="button" data-slot="configuration-applied-row" onClick={reveal}
        className="bg-surface text-muted-foreground hover:text-foreground focus-ring flex max-w-[85%] min-w-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-2sm">
        {applied.failed > 0
          ? <AlertTriangleIcon className="text-warning size-3.5 shrink-0" aria-hidden="true" />
          : <CheckIcon className="text-success size-3.5 shrink-0" aria-hidden="true" />}
        <span className="min-w-0 truncate">你应用了配置：<span className="text-foreground">{applied.title}</span> · {parts.join(" · ")}</span>
        {applied.failed > 0 && <span className="text-warning shrink-0">· {applied.failed} 项失败</span>}
      </button>
    </MessagePrimitive.Root>
  );
}
