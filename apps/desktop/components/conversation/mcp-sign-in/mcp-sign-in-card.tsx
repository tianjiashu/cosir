import { useQuery } from "@tanstack/react-query";
import { ArrowUpRightIcon } from "lucide-react";
import { useNavigate } from "react-router-dom";

import { BrandTile } from "@/components/brand/brand-tile";
import { useMCPServerTests } from "@/components/configuration/mcp/use-mcp-server-tests";
import { useAttachmentWorkspaceId } from "@/components/conversation/thread/attachment-context";
import { ThinkingLabel } from "@/components/conversation/turn/thinking-label";
import { Button } from "@/components/ui/button";
import type { MCPServer } from "@/lib/api/extensions";
import type { MCPSignInEntry } from "@/lib/assistant/turn/mcp-sign-in-layout";
import { mcpSignInKey } from "@/lib/assistant/turn/mcp-sign-in-layout";
import { mcpServerBrand } from "@/lib/brand/mcp-server-brand";
import { MCPServerTestController, type ServerTestState } from "@/lib/mcp/server-test-controller";
import { mcpServersQueryOptions } from "@/lib/query/query-options";

type Props = { entries: readonly MCPSignInEntry[]; interactive: boolean };

/** 服务此刻不需要用户登录时行上写的状态（主状态是后端事实，规则只在后端 `configuration_view`）。 */
const SETTLED_LABELS: Partial<Record<MCPServer["status"], string>> = {
  available: "已可用",
  disabled: "已停用",
  missing_variables: "缺少变量",
  invalid_configuration: "配置有误",
  untested: "待测试",
};

/**
 * 回复下方的需要登录卡（同连接器建议卡的样式）：这一回合因需要登录而失败的 MCP 服务，一个服务一行——品牌图标、名字、
 * 右侧按服务**此刻**的状态给出操作。状态读配置页同一个服务查询，登录走同一个测试控制器（键见
 * `MCPServerTestController.serverKey`），所以在配置页或配置提议卡上登录了，这里立刻跟着变；不冻结失败那一刻的状态。
 *
 * 服务已被删除或改名的那一行不画，一行都没有时整张卡不画。登录之后不自动重试：Agent 下次请求前会收到「用户已登录」
 * 的通知（后端 `request_notices`），由用户决定是否继续。只读面（继承的历史、子会话阅读器）只显示状态、不给按钮。
 */
export function MCPSignInCard({ entries, interactive }: Props) {
  const workspaceId = useAttachmentWorkspaceId();
  const navigate = useNavigate();
  // 工作区的服务列表含继承的系统级服务，一次查询就能对上两个作用域。
  const servers = useQuery({ ...mcpServersQueryOptions(workspaceId ?? null), enabled: workspaceId !== undefined });
  const systemTests = useMCPServerTests(null);
  const workspaceTests = useMCPServerTests(workspaceId ?? null);
  const loaded = servers.data?.servers;
  const rows = entries.flatMap((entry): { entry: MCPSignInEntry; server: MCPServer | null }[] => {
    if (!loaded) return [{ entry, server: null }];
    const server = loaded.find((item) => item.scope === entry.target.scope && item.name === entry.target.server);
    return server ? [{ entry, server }] : [];
  });
  if (!rows.length) return null;
  const configurationPath = workspaceId !== undefined ? `/workspaces/${workspaceId}/configuration/mcp` : "/configuration/mcp";
  return (
    <section data-slot="mcp-sign-in-card" aria-label="需要登录的 MCP 服务" className="border-border bg-card max-w-flow-card overflow-hidden rounded-xl border">
      <header className="border-border text-foreground border-b px-4 py-2.5 text-sm">需要登录的 MCP 服务</header>
      <ul className="py-1">
        {rows.map(({ entry, server }) => {
          const tests = entry.target.scope === "workspace" ? workspaceTests : systemTests;
          const key = MCPServerTestController.serverKey(entry.target.server);
          return (
            <SignInRow
              key={mcpSignInKey(entry.target)}
              name={entry.target.server}
              server={server}
              testState={tests.states[key]}
              interactive={interactive && workspaceId !== undefined}
              onAuthorize={() => server && void tests.controller.authorize(key, server)}
              onCancel={() => tests.controller.cancel(key)}
            />
          );
        })}
      </ul>
      <button
        type="button"
        className="text-muted-foreground hover:text-foreground flex w-full items-center gap-1 px-4 pt-1 pb-3 text-left text-2sm"
        onClick={() => navigate(configurationPath)}
      >
        在配置页管理 MCP 服务<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
      </button>
    </section>
  );
}

function SignInRow({ name, server, testState, interactive, onAuthorize, onCancel }: {
  name: string;
  server: MCPServer | null;
  testState: ServerTestState | undefined;
  interactive: boolean;
  onAuthorize: () => void;
  onCancel: () => void;
}) {
  const failure = testState?.phase === "done" && !testState.result.success ? testState.result.error || "授权没有完成" : null;
  return (
    <li data-slot="mcp-sign-in-row" data-status={server?.status ?? "loading"} className="flex flex-col gap-1 px-4 py-1.5">
      <div className="flex min-w-0 items-center gap-3">
        <BrandTile brand={server ? mcpServerBrand(server) : null} />
        <span className="text-foreground min-w-0 flex-1 truncate text-sm">{name}</span>
        <RowAction server={server} testState={testState} interactive={interactive} retry={failure !== null} onAuthorize={onAuthorize} onCancel={onCancel} />
      </div>
      {failure && server?.status === "authorization_required" && <p className="text-destructive pl-10 text-xs">{failure}</p>}
    </li>
  );
}

function RowAction({ server, testState, interactive, retry, onAuthorize, onCancel }: {
  server: MCPServer | null;
  testState: ServerTestState | undefined;
  interactive: boolean;
  retry: boolean;
  onAuthorize: () => void;
  onCancel: () => void;
}) {
  if (!server) return <ThinkingLabel active className="text-muted-foreground text-xs">正在读取状态…</ThinkingLabel>;
  if (testState?.phase === "authorizing") {
    return (
      <span className="flex shrink-0 items-center gap-2 text-xs">
        <ThinkingLabel active className="text-muted-foreground">正在浏览器中登录</ThinkingLabel>
        {interactive && <Button type="button" variant="ghost" size="xs" onClick={onCancel}>取消</Button>}
      </span>
    );
  }
  if (server.status !== "authorization_required") {
    return <span className="bg-muted text-muted-foreground shrink-0 rounded-md px-2.5 py-1 text-xs">{SETTLED_LABELS[server.status] ?? server.status}</span>;
  }
  if (!interactive) return <span className="text-muted-foreground shrink-0 text-xs">需要登录</span>;
  return (
    <Button type="button" variant="secondary" size="xs" disabled={testState?.phase === "testing"} onClick={onAuthorize}>
      {retry ? "重新登录" : "登录授权"}
    </Button>
  );
}
