import { KeyRoundIcon } from "lucide-react";

import { ThinkingLabel } from "@/components/conversation/turn/thinking-label";
import { Button } from "@/components/ui/button";
import type { MCPServerConfiguration } from "@/lib/api/extensions";
import type { ServerTestState } from "@/lib/mcp/server-test-controller";

/**
 * 待登录条目下面展开的一行：「登录授权」（主）·「跳过」；授权进行中写「已在浏览器中打开，完成后回到这里」并可取消。
 *
 * 授权走配置页同一个测试控制器（`MCPServerTestController.forScope`，键与配置页的服务行相同：`server:<名称>`），所以从卡片
 * 发起的授权在配置页同样看得到、离开对话也不丢；结果由卡片据此判断这一项是否已了结（见 `ProposalCard` 的自动完成）。
 */
export function ProposalLoginStep({ name, testState, skipped, disabled, onAuthorize, onCancel, onSkip }: {
  name: string;
  testState: ServerTestState | undefined;
  skipped: boolean;
  disabled: boolean;
  onAuthorize: () => void;
  onCancel: () => void;
  onSkip: () => void;
}) {
  if (skipped) return <p className="text-muted-foreground pl-1 text-xs">已跳过登录，之后可在配置页登录授权。</p>;
  if (testState?.phase === "authorizing") {
    return (
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <ThinkingLabel active className="text-muted-foreground min-w-0 flex-1 truncate">
          {testState.host ? `已在浏览器中打开 ${testState.host}，完成后回到这里` : "正在打开登录授权页…"}
        </ThinkingLabel>
        <Button type="button" variant="ghost" size="xs" onClick={onCancel}>取消</Button>
      </div>
    );
  }
  const result = testState?.phase === "done" ? testState.result : null;
  if (result?.success) return <p className="text-success pl-1 text-xs">已授权 · 发现 {result.tools.length} 个工具</p>;
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs">
      <span className={result ? "text-destructive min-w-0 flex-1" : "text-muted-foreground min-w-0 flex-1"}>
        {result ? `授权没有完成：${result.error || "请重试"}` : `${name} 要求你在浏览器里登录并授权一次。`}
      </span>
      <Button type="button" variant="ghost" size="xs" disabled={disabled} onClick={onSkip}>跳过</Button>
      <Button type="button" size="xs" disabled={disabled || testState?.phase === "testing"} onClick={onAuthorize}><KeyRoundIcon />登录授权</Button>
    </div>
  );
}

/** 条目 payload 里的 MCP 配置（`mcp_server` 的 `config`）；形状由后端保证，这里只取出来交给测试控制器。 */
export function mcpConfigOf(payload: Record<string, unknown>): MCPServerConfiguration | null {
  const config = payload.config;
  return config && typeof config === "object" && typeof (config as { name?: unknown }).name === "string" ? config as MCPServerConfiguration : null;
}
