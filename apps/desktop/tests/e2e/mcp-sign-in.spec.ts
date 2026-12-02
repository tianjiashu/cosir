import { expect, test, type Page } from "@playwright/test";

import type { TransportState } from "../../lib/assistant/contract";
import { API_ORIGIN as origin } from "./e2e-env";
import { seedState } from "./transport-fixtures";

/**
 * 需要登录卡：MCP 调用因需要登录而失败时（part 的 `mcpSignIn`），回复下方按回合合成一张卡，过程收起也常显。一行一个服务：
 * 品牌图标、名字、按服务**此刻**的状态给出操作；登录走配置页同一个授权流程，授权完服务列表一刷新这一行就变成「已可用」。
 */
const SESSION = 9;
const LAUNCH = { modelConfigId: null, reasoningEffort: null };

function failedCall(id: string, server: string) {
  return {
    type: "tool-call" as const, presentation: "activity" as const, awaitingUser: false, toolCallId: id, toolName: `mcp__${server}__search`,
    status: "failed" as const, args: { query: "周报" }, error: null, displayData: { status_hint: "需要登录" },
    mcpSignIn: { scope: "workspace" as const, server },
  };
}

function stateWith(...servers: string[]): TransportState {
  return {
    title: "查文档",
    messages: [
      { id: "1", role: "user", turn: 1, inherited: false, clientMessageId: null, outcome: null, source: null, parts: [{ type: "text", text: "帮我在 Notion 里找上周的周报", status: "completed" }] },
      {
        id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, clientMessageId: null, source: null,
        outcome: { status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, durationMs: 0 },
        parts: [
          ...servers.map((server, i) => failedCall(`call-${i}`, server)),
          { type: "text", text: "Notion 需要你先登录授权，用下面的按钮登录后告诉我继续。", status: "completed", finalReply: true },
        ],
      },
    ],
    messageOffset: 0,
    activity: { modelActivity: null, turn: 1, resumable: false, status: "completed", endReason: "end", error: null, usage: null, contextWindowTotal: null, launch: LAUNCH, startedAt: "2026-12-02T00:00:00.000Z" },
    queuedMessages: [], deliverables: [], lineage: { startedSessions: [] }, terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
  } as TransportState;
}

function mcpServer(name: string, url: string, status: string) {
  return {
    name, transport: "streamable_http", command: "", args: [], env: {}, url, headers: {}, oauth: null, enabled: true,
    status, scope: "workspace", overrides: false, variables: [], literal_fields: [],
  };
}

const card = (page: Page) => page.locator('[data-slot="mcp-sign-in-card"]');
const row = (page: Page, name: string) => card(page).locator('[data-slot="mcp-sign-in-row"]').filter({ hasText: name });

/** 服务列表与授权接口的受控替身：不做真实 OAuth；`window.open` 换成记录器；`finish()` 模拟用户在浏览器里同意。 */
async function mockServers(page: Page, servers: ReturnType<typeof mcpServer>[]) {
  let finish: (() => void) | null = null;
  await page.addInitScript(() => {
    const opened: string[] = [];
    (window as unknown as { __opened: string[] }).__opened = opened;
    window.open = (url?: string | URL) => { opened.push(String(url)); return null; };
  });
  await page.route(`${origin}/workspaces/7/configuration/mcp-servers`, (route) => route.fulfill({ json: { servers } }));
  await page.route(`${origin}/workspaces/7/configuration/mcp-servers/authorize`, (route) => route.fulfill({
    json: { status: "authorization_required", flow_id: "flow-1", authorization_url: "https://mcp.notion.com/authorize" },
  }));
  await page.route(`${origin}/configuration/mcp-authorizations/**`, async (route) => {
    // 等用户在浏览器里授权：`finish()` 时授权完成，本机记录变成可用（列表随之重读）。
    await new Promise<void>((resolve) => { finish = resolve; });
    servers[0] = { ...servers[0], status: "available" };
    await route.fulfill({ json: { status: "completed", success: true, tools: [{ name: "search", description: "", input_schema: {} }], error: null, failure_kind: null, needs_sign_in: false, agent_available: true } }).catch(() => undefined);
  });
  return {
    opened: () => page.evaluate(() => (window as unknown as { __opened: string[] }).__opened),
    finish: () => finish?.(),
  };
}

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION, title: "查文档" } });
});

test("回复下方出现需要登录卡；点「登录授权」打开浏览器，授权完成后这一行变成「已可用」", async ({ page, request }) => {
  const auth = await mockServers(page, [mcpServer("notion", "https://mcp.notion.com/mcp", "authorization_required")]);
  await seedState(request, SESSION, stateWith("notion", "notion"));
  await page.goto(`/sessions/${SESSION}`);

  // 过程默认收起（有最终回复），卡片不随它收起，排在回复之后；同一个服务失败两次只有一行。
  await expect(card(page)).toBeVisible();
  const reply = await page.getByText("Notion 需要你先登录授权").boundingBox();
  expect((await card(page).boundingBox())!.y).toBeGreaterThan(reply!.y);
  await expect(card(page).locator('[data-slot="mcp-sign-in-row"]')).toHaveCount(1);
  await expect(card(page)).toContainText("需要登录的 MCP 服务");
  // 品牌图标是内置路径，不联网。
  await expect(row(page, "notion").locator("svg path")).toHaveCount(1);
  await expect(card(page).locator("img")).toHaveCount(0);
  await card(page).screenshot({ path: "test-results/mcp-sign-in-card.png" });

  await row(page, "notion").getByRole("button", { name: "登录授权" }).click();
  await expect(row(page, "notion")).toContainText("正在浏览器中登录");
  await expect.poll(auth.opened).toEqual(["https://mcp.notion.com/authorize"]);
  await card(page).screenshot({ path: "test-results/mcp-sign-in-card-authorizing.png" });

  auth.finish();
  await expect(row(page, "notion")).toContainText("已可用");
  await expect(row(page, "notion").getByRole("button", { name: "登录授权" })).toHaveCount(0);
  await card(page).screenshot({ path: "test-results/mcp-sign-in-card-signed-in.png" });
});

test("服务已经在别处登录好：卡片按此刻的状态显示「已可用」，不给登录按钮", async ({ page, request }) => {
  await mockServers(page, [mcpServer("notion", "https://mcp.notion.com/mcp", "available")]);
  await seedState(request, SESSION, stateWith("notion"));
  await page.goto(`/sessions/${SESSION}`);
  await expect(row(page, "notion")).toContainText("已可用");
  await expect(row(page, "notion").getByRole("button")).toHaveCount(0);
});

test("服务已被删除：卡片不画；底栏去配置页", async ({ page, request }) => {
  await mockServers(page, [mcpServer("linear", "https://mcp.linear.app/mcp", "authorization_required")]);
  await seedState(request, SESSION, stateWith("notion", "linear"));
  await page.goto(`/sessions/${SESSION}`);
  await expect(row(page, "linear")).toBeVisible();
  await expect(row(page, "notion")).toHaveCount(0);
  await card(page).getByRole("button", { name: "在配置页管理 MCP 服务" }).click();
  await expect(page).toHaveURL(/\/workspaces\/7\/configuration\/mcp$/);
});
