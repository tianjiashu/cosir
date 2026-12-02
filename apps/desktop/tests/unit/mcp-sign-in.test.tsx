import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { siLinear, siNotion } from "simple-icons";
import { describe, expect, it, vi } from "vitest";

import { BrandTile } from "@/components/brand/brand-tile";
import { MCPSignInCard } from "@/components/conversation/mcp-sign-in/mcp-sign-in-card";
import { AttachmentWorkspaceContext } from "@/components/conversation/thread/attachment-context";
import type { MCPServer, MCPServerConfiguration, MCPServerTestResult } from "@/lib/api/extensions";
import type { TransportMessagePart } from "@/lib/assistant/contract";
import { collectMCPSignIns, type MCPSignInEntry } from "@/lib/assistant/turn/mcp-sign-in-layout";
import { mcpServerBrand } from "@/lib/brand/mcp-server-brand";
import { MCPServerTestController } from "@/lib/mcp/server-test-controller";
import { createQueryClient } from "@/lib/query/query-client";
import { queryKeys } from "@/lib/query/query-keys";
import { toolCallPart } from "./transport-fixtures";

// 服务端渲染没有订阅：测试控制器的 hook 改成直接读常驻实例当前的进展（实例与绑定的接口照旧，见 `forScope`）。
vi.mock("@/components/configuration/mcp/use-mcp-server-tests", async () => {
  const { MCPServerTestController: Controller } = await import("@/lib/mcp/server-test-controller");
  return {
    useMCPServerTests: (workspaceId: number | null) => {
      const controller = Controller.forScope(workspaceId, () => {
        throw new Error("the test binds the controller before rendering");
      });
      return { controller, states: controller.getSnapshot() };
    },
  };
});

const remote = (name: string, url: string): MCPServerConfiguration => ({
  name, transport: "streamable_http", command: "", args: [], env: {}, url, headers: {}, oauth: null, enabled: true,
});
const local = (name: string, ...args: string[]): MCPServerConfiguration => ({
  name, transport: "stdio", command: "npx", args, env: {}, url: "", headers: {}, oauth: null, enabled: true,
});

describe("mcpServerBrand", () => {
  it("recognises a remote server by host, a local one by package, then by its name", () => {
    expect(mcpServerBrand(remote("anything", "https://mcp.notion.com/mcp"))?.title).toBe("Notion");
    expect(mcpServerBrand(local("x", "-y", "@notionhq/notion-mcp-server@latest"))?.title).toBe("Notion");
    expect(mcpServerBrand(local("gh", "run", "-i", "ghcr.io/github/github-mcp-server"))?.title).toBe("GitHub");
    expect(mcpServerBrand(local("linear-official", "-y", "some-proxy"))?.title).toBe("Linear");
  });

  // 潜在缺陷：托管平台路径里的品牌名把第三方转发的服务画成官方图标。
  it("does not take the brand from a hosting platform's path", () => {
    expect(mcpServerBrand(remote("proxy", "https://server.smithery.ai/@smithery-ai/github/mcp"))).toBeNull();
    expect(mcpServerBrand(remote("vars", "https://${HOST}/mcp"))).toBeNull();
    expect(mcpServerBrand(local("playwright", "-y", "@playwright/mcp"))).toBeNull();
    // 本地桥接远程服务（mcp-remote）：网址同样只看主机名。
    expect(mcpServerBrand(local("bridge", "-y", "mcp-remote", "https://server.smithery.ai/@x/github/mcp"))).toBeNull();
    expect(mcpServerBrand(local("bridge", "-y", "mcp-remote", "https://mcp.notion.com/mcp"))?.title).toBe("Notion");
  });
});

describe("BrandTile", () => {
  it("uses the brand colour, falls back to the text colour for near-black brands, and draws the MCP icon when unknown", () => {
    expect(renderToStaticMarkup(<BrandTile brand={siLinear} />)).toContain(`fill="#${siLinear.hex}"`);
    // Notion 是纯黑：深色主题下会看不见，改用前景色。
    expect(renderToStaticMarkup(<BrandTile brand={siNotion} />)).toContain('fill="currentColor"');
    const unknown = renderToStaticMarkup(<BrandTile brand={null} />);
    expect(unknown).toContain('fill="currentColor"');
    expect(unknown).not.toContain("<img");
  });
});

describe("collectMCPSignIns", () => {
  const failed = (id: string, server: string, scope: "system" | "workspace" = "system"): TransportMessagePart =>
    ({ ...toolCallPart(id, `mcp__${server}__call`), status: "failed", mcpSignIn: { scope, server } }) as TransportMessagePart;

  it("lists each server once, in the order it first failed, and reuses the previous list when nothing changed", () => {
    const parts = [failed("a", "notion"), toolCallPart("b", "read_file") as TransportMessagePart, failed("c", "notion"), failed("d", "linear", "workspace")];
    const entries = collectMCPSignIns(parts);
    expect(entries.map((entry) => `${entry.index}:${entry.target.scope}:${entry.target.server}`)).toEqual(["0:system:notion", "3:workspace:linear"]);
    expect(collectMCPSignIns(parts, entries)).toBe(entries);
    expect(collectMCPSignIns([toolCallPart("x", "read_file") as TransportMessagePart])).toEqual([]);
  });
});

const server = (config: MCPServerConfiguration, scope: "system" | "workspace", status: MCPServer["status"]): MCPServer => ({
  ...config, scope, status, overrides: false, variables: [], literal_fields: [],
});

const idleApi = () => ({
  test: vi.fn(), authorize: vi.fn(), wait: vi.fn(), cancel: vi.fn(async () => ({})), openBrowser: vi.fn(), onSettled: vi.fn(),
});

function renderCard(entries: readonly MCPSignInEntry[], servers: MCPServer[] | undefined, { interactive = true, workspaceId = 7 } = {}) {
  MCPServerTestController.forScope(null, idleApi);
  MCPServerTestController.forScope(workspaceId, idleApi);
  const client = createQueryClient();
  if (servers) client.setQueryData(queryKeys.mcpServers(workspaceId), { servers });
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <AttachmentWorkspaceContext.Provider value={workspaceId}>
          <MCPSignInCard entries={entries} interactive={interactive} />
        </AttachmentWorkspaceContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const entry = (index: number, server: string, scope: "system" | "workspace" = "system"): MCPSignInEntry => ({ index, target: { scope, server } });

describe("MCPSignInCard", () => {
  // 目的：按钮看服务此刻的状态；潜在缺陷：冻结失败那一刻，别处早登录好了卡上还写「登录授权」。
  it("gives each server an action from its current status", () => {
    const html = renderCard(
      [entry(0, "notion"), entry(1, "linear", "workspace"), entry(2, "gone")],
      [server(remote("notion", "https://mcp.notion.com/mcp"), "system", "authorization_required"),
        server(remote("linear", "https://mcp.linear.app/mcp"), "workspace", "available")],
    );
    expect(html).toContain("需要登录的 MCP 服务");
    expect(html).toContain("登录授权");
    expect(html).toContain("已可用");
    expect(html).toContain("在配置页管理 MCP 服务");
    // 已被删除或改名的服务不画那一行。
    expect(html).not.toContain(">gone<");
    expect(html.match(/data-slot="mcp-sign-in-row"/g)).toHaveLength(2);
  });

  it("matches the server by scope: a workspace server of the same name is not the system one", () => {
    const html = renderCard([entry(0, "notion", "system")], [server(remote("notion", "https://mcp.notion.com/mcp"), "workspace", "available")]);
    expect(html).toBe("");
  });

  it("draws nothing when every server is gone, and shows loading rows before the list arrives", () => {
    expect(renderCard([entry(0, "gone")], [])).toBe("");
    expect(renderCard([entry(0, "notion")], undefined)).toContain("正在读取状态");
  });

  it("shows status only, no button, on a read-only surface", () => {
    const html = renderCard([entry(0, "notion")], [server(remote("notion", "https://mcp.notion.com/mcp"), "system", "authorization_required")], { interactive: false });
    expect(html).toContain("需要登录");
    expect(html).not.toContain("<button type=\"button\" class=\"inline-flex");
    expect(html).not.toContain("登录授权");
  });

  // 目的：卡片与配置页、配置提议卡共用同一个授权进度；潜在缺陷：卡片自己起一套状态，在别处开始的授权这里看不到。
  it("shows a sign-in that is already under way in the shared controller", async () => {
    const pending = new Promise<MCPServerTestResult>(() => {});
    // 作用域实例是常驻单例：用一个前面没用过的工作区，绑上会停在浏览器那一步的接口。
    const controller = MCPServerTestController.forScope(42, () => ({
      test: vi.fn(), authorize: vi.fn(async () => ({ status: "authorization_required" as const, flow_id: "f", authorization_url: "https://mcp.notion.com/authorize" })),
      wait: vi.fn(() => pending), cancel: vi.fn(async () => ({})), openBrowser: vi.fn(), onSettled: vi.fn(),
    }));
    void controller.authorize(MCPServerTestController.serverKey("notion"), remote("notion", "https://mcp.notion.com/mcp"));
    await Promise.resolve();
    await Promise.resolve();
    const html = renderCard(
      [entry(0, "notion", "workspace")],
      [server(remote("notion", "https://mcp.notion.com/mcp"), "workspace", "authorization_required")],
      { workspaceId: 42 },
    );
    expect(html).toContain("正在浏览器中登录");
    expect(html).not.toContain("登录授权");
  });
});
