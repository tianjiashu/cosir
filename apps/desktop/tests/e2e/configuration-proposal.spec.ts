import { expect, test, type Page } from "@playwright/test";

import type { TransportConfigurationOutcome, TransportMessagePart } from "../../lib/assistant/contract";
import type { ConfigurationProposal } from "../../lib/configuration-proposal/proposal-display";
import { API_ORIGIN as origin } from "./e2e-env";
import { completedState, readState, seedState } from "./transport-fixtures";

/**
 * 配置提议（`propose_configuration`，展示数据 `configuration-proposal`）的界面流程：对话卡的待应用、填密钥后应用、差一步时跳过登录、
 * 工作台里的文档 diff、已应用后的还原确认，以及配置页「让 Cosir 帮我添加」的预填。结局只读后端事实（模拟后端按契约写回 part 的
 * `configurationOutcome` 与应用消息）。
 */
const SESSION = 9;
const TOKEN = "ghp_e2e_secret_value";

const githubServer = (url: string) => ({ name: "github", transport: "streamable_http", command: "", args: [], env: {}, url, headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }, oauth: null, enabled: true });

function proposal(overrides: Partial<ConfigurationProposal> = {}): ConfigurationProposal {
  return {
    kind: "configuration-proposal",
    title: "接入 GitHub MCP",
    items: [
      { id: "i1", type: "mcp_server", action: "add", scope: "system", target: "github", payload: { config: githubServer("https://api.githubcopilot.com/mcp/"), replaces: null } },
      {
        id: "i2", type: "document", action: "modify", scope: "workspace", target: "AGENTS.md",
        payload: { document: "workspace_instructions", before: "## 开发约定\n- 提交前跑一次测试\n", after: "## 开发约定\n- 提交前运行 pnpm test\n- 提交信息用中文\n", added: 2, removed: 1 },
      },
    ],
    secrets: [{ id: "s1", label: "GitHub 个人访问令牌", hint: "需要 repo、read:org 权限", help_url: "https://github.com/settings/tokens", variable: "GITHUB_TOKEN", configured: false }],
    ...overrides,
  };
}

function proposalState(display: ConfigurationProposal, configurationOutcome?: TransportConfigurationOutcome) {
  const call = {
    type: "tool-call", presentation: "standalone", toolCallId: "call-config", toolName: "propose_configuration", status: "completed", awaitingUser: false,
    args: { title: display.title }, displayData: display, ...(configurationOutcome ? { configurationOutcome } : {}),
  } as TransportMessagePart;
  return completedState(1, { id: "u1", parts: [{ type: "text", text: "帮我接上 GitHub" }] }, [
    call,
    { type: "text", text: "填入令牌后点「应用并验证」，我会确认能连上。", finalReply: true },
  ]);
}

const card = (page: Page) => page.locator('[data-slot="configuration-proposal-card"]');

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION, title: "配置会话" } });
});

test("待应用：密钥没填时主按钮禁用并说明；填好后应用，卡片收成已应用，用户侧出现一行「你应用了配置」，密钥不进快照", async ({ page, request }) => {
  await seedState(request, SESSION, proposalState(proposal()));
  await page.goto(`/sessions/${SESSION}`);
  const awaiting = card(page).locator('[data-slot="awaiting-card"]');
  await expect(awaiting).toContainText("Cosir 提议修改配置");
  await expect(awaiting).toContainText("接入 GitHub MCP");
  await expect(awaiting.locator('[data-slot="proposal-item-row"]')).toHaveCount(2);
  await expect(awaiting).toContainText("+2");
  await expect(awaiting).toContainText("只保存在这台电脑上，Cosir 和模型都看不到。");

  const apply = awaiting.getByRole("button", { name: "应用并验证" });
  await expect(apply).toBeDisabled();
  await expect(awaiting).toContainText("还需要填写：GitHub 个人访问令牌");

  const secret = awaiting.getByLabel("GitHub 个人访问令牌", { exact: true });
  await expect(secret).toHaveAttribute("type", "password");
  await secret.fill(TOKEN);
  await awaiting.getByRole("button", { name: "显示GitHub 个人访问令牌" }).click();
  await expect(secret).toHaveAttribute("type", "text");
  await expect(apply).toBeEnabled();
  // 焦点在密钥框里按回车等于点主按钮。
  await secret.press("Enter");

  const applied = page.locator('[data-slot="configuration-proposal-applied"]');
  await expect(applied).toContainText("已应用 · 接入 GitHub MCP");
  await expect(applied).toContainText("2 项");
  await expect(card(page).locator('[data-slot="awaiting-card"]')).toHaveCount(0);
  await expect(page.locator('[data-slot="configuration-applied-row"]')).toContainText("你应用了配置：接入 GitHub MCP · 2 项");

  const telemetry = await (await request.get(`${origin}/__test__/telemetry`)).json();
  const sent = telemetry.requestBodies.find((body: { configurationCommand?: string }) => body.configurationCommand === "apply");
  expect(sent.items).toEqual([{ id: "i1", payload: null }, { id: "i2", payload: null }]);
  expect(sent.secretSlots).toEqual(["s1"]);
  expect(JSON.stringify(await readState(request, SESSION))).not.toContain(TOKEN);
});

test("差一步：需要登录的条目就地展开「登录授权 / 跳过」，跳过后自动完成并发出应用消息", async ({ page, request }) => {
  const display = proposal({
    title: "接入 Notion MCP",
    items: [{ id: "i1", type: "mcp_server", action: "add", scope: "system", target: "notion", payload: { config: { ...githubServer("https://mcp.notion.com/oauth"), name: "notion", headers: {} }, replaces: null } }],
    secrets: [],
  });
  await seedState(request, SESSION, proposalState(display));
  await page.goto(`/sessions/${SESSION}`);
  await card(page).getByRole("button", { name: "应用并验证" }).click();

  const awaiting = card(page).locator('[data-slot="awaiting-card"]');
  await expect(awaiting).toContainText("需要登录授权");
  await expect(awaiting).toContainText("已写入 · 还差一步");
  await expect(awaiting.getByRole("button", { name: "登录授权" })).toBeVisible();
  await awaiting.getByRole("button", { name: "跳过" }).click();

  const applied = page.locator('[data-slot="configuration-proposal-applied"]');
  await expect(applied).toContainText("已应用 · 接入 Notion MCP");
  await expect(page.locator('[data-slot="configuration-applied-row"]')).toContainText("接入 Notion MCP");
  await applied.getByRole("button", { name: "展开" }).click();
  await expect(applied).toContainText("已跳过");
  const telemetry = await (await request.get(`${origin}/__test__/telemetry`)).json();
  expect(telemetry.requestBodies.filter((body: { configurationCommand?: string }) => body.configurationCommand === "finish")).toHaveLength(1);
});

test("在工作台中审阅：文档条目显示按行 diff，取消勾选的条目不随应用提交，改过的内容随 payload 提交", async ({ page, request }) => {
  await seedState(request, SESSION, proposalState(proposal()));
  await page.goto(`/sessions/${SESSION}`);
  await card(page).getByRole("button", { name: "在工作台中审阅" }).click();

  const surface = page.getByRole("region", { name: "配置变更：接入 GitHub MCP" });
  await expect(surface).toBeVisible();
  await expect(surface).toContainText("已选 2 / 2 项");
  await surface.getByRole("button", { name: /AGENTS\.md/ }).click();
  const diff = surface.locator('[data-slot="document-diff"]');
  await expect(diff.locator('[data-diff="remove"]')).toContainText("提交前跑一次测试");
  await expect(diff.locator('[data-diff="add"]')).toHaveCount(2);
  await surface.getByRole("button", { name: "全文" }).click();
  await expect(diff.locator('[data-diff="same"]').first()).toContainText("## 开发约定");

  // 不应用 MCP 服务：它引用的密钥随之不再必填，主按钮可点。
  await surface.getByRole("checkbox", { name: "应用 MCP 服务 github" }).uncheck();
  await expect(surface).toContainText("已选 1 / 2 项");
  await surface.getByRole("button", { name: "应用所选并验证" }).click();
  await expect(surface.locator('[data-slot="configuration-proposal-applied"]')).toContainText("1 项");
  const telemetry = await (await request.get(`${origin}/__test__/telemetry`)).json();
  const sent = telemetry.requestBodies.find((body: { configurationCommand?: string }) => body.configurationCommand === "apply");
  expect(sent.items).toEqual([{ id: "i2", payload: null }]);
  expect(sent.secretSlots).toEqual([]);
});

test("还原先确认（设计 3.6 的文案），确认后卡片只留「已还原」的痕迹；没有还原点（只导入了 Skill）时不出还原", async ({ page, request }) => {
  const outcome: TransportConfigurationOutcome = {
    state: "applied", restorable: true,
    items: [{ id: "i1", result: "applied", verification: "verified", message: "已连接 · 26 个工具", edited_fields: [] }],
  };
  await seedState(request, SESSION, proposalState(proposal(), outcome));
  await page.goto(`/sessions/${SESSION}`);
  const applied = page.locator('[data-slot="configuration-proposal-applied"]');
  await expect(applied).toContainText("已连接 · 26 个工具");
  await applied.getByRole("button", { name: "还原" }).click();
  const dialog = page.getByRole("alertdialog").or(page.getByRole("dialog"));
  await expect(dialog).toContainText("恢复到应用之前的配置？");
  await expect(dialog).toContainText("之后在别处做的修改不受影响。");
  await dialog.getByRole("button", { name: "还原" }).click();
  await expect(page.locator('[data-slot="configuration-proposal-trace"]')).toContainText("已还原 · 接入 GitHub MCP");

  await seedState(request, SESSION, proposalState(proposal(), { ...outcome, restorable: false }));
  await page.reload();
  await expect(page.locator('[data-slot="configuration-proposal-applied"]')).toBeVisible();
  await expect(page.locator('[data-slot="configuration-proposal-applied"]').getByRole("button", { name: "还原" })).toHaveCount(0);
});

test("部分失败：警示色计数并默认展开原因，「让 Cosir 修复」把预填放进输入框、不发送", async ({ page, request }) => {
  const outcome: TransportConfigurationOutcome = {
    state: "applied", restorable: true,
    items: [
      { id: "i1", result: "applied", verification: "failed", message: "命令不存在：npx", edited_fields: [] },
      { id: "i2", result: "applied", verification: null, message: null, edited_fields: [] },
    ],
  };
  await seedState(request, SESSION, proposalState(proposal(), outcome));
  await page.goto(`/sessions/${SESSION}`);
  const applied = page.locator('[data-slot="configuration-proposal-applied"]');
  await expect(applied).toContainText("1 项未成功");
  await expect(applied).toContainText("命令不存在：npx");
  await applied.getByRole("button", { name: "让 Cosir 修复" }).click();
  await expect(page.getByLabel("消息输入")).toContainText("「接入 GitHub MCP」有 1 项没成功（github：命令不存在：npx），帮我修好。");
  const telemetry = await (await request.get(`${origin}/__test__/telemetry`)).json();
  expect(telemetry.requestBodies.filter((body: { message?: unknown }) => body.message)).toHaveLength(0);
});

test("不用了：卡片收成「已放弃」的痕迹，可展开看提议了什么", async ({ page, request }) => {
  await seedState(request, SESSION, proposalState(proposal()));
  await page.goto(`/sessions/${SESSION}`);
  await card(page).getByRole("button", { name: "不用了" }).click();
  const trace = page.locator('[data-slot="configuration-proposal-trace"]');
  await expect(trace).toContainText("已放弃 · 接入 GitHub MCP");
  await trace.getByRole("button", { name: /已放弃/ }).click();
  await expect(trace.locator('[data-slot="proposal-item-row"]')).toHaveCount(2);
});

test("配置页入口：「让 Cosir 帮我添加」打开工作区的新会话，输入框预填并聚焦", async ({ page }) => {
  await page.route(`${origin}/workspaces/7/configuration/mcp-servers`, (route) => route.fulfill({ json: { servers: [] } }));
  await page.goto("/workspaces/7/configuration/mcp");
  await page.getByRole("button", { name: "让 Cosir 帮我添加" }).click();
  await expect(page).toHaveURL(/\/sessions\/42$/);
  const composer = page.getByLabel("消息输入");
  await expect(composer).toContainText("帮我接入一个 MCP 服务：");
  await expect(composer).toBeFocused();
});
