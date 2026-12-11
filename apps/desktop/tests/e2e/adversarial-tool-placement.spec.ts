import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

import { API_ORIGIN as origin } from "./e2e-env";
import { completedState, readState, type FixtureState } from "./transport-fixtures";
import type { FixturePart } from "../support/compose-reply.mjs";

/**
 * 末尾卡片在运行中就出现、之后别的卡片插到它前面：用户已经在上面做的事不能丢，也不能要等回复结束才能处理。
 * 快照分几次种入，走真实的订阅、frame store 与渲染；清单由夹具按后端同一规则补（`compose-reply.mjs`）。
 */
const SESSION = 9;
const BACKGROUND = "主线在重构调用方，侧线只查这一块，不改主线文件。".repeat(4);

const text = (value: string, body = false): FixturePart => ({ type: "text", text: value, status: "completed", ...(body ? { body: true } : {}) } as FixturePart);
const call = (id: string, toolName: string, displayData: object | null, extra: object = {}): FixturePart =>
  ({ type: "tool-call", toolCallId: id, toolName, status: "completed", awaitingUser: false, args: {}, displayData, ...extra } as FixturePart);

const configuration = call("call-config", "propose_configuration", {
  kind: "configuration-proposal",
  title: "接入 GitHub MCP",
  items: [{
    id: "i1", type: "mcp_server", action: "add", scope: "system", target: "github", preview: {}, secret_slots: ["s1"],
    payload: { config: { name: "github", transport: "streamable_http", command: "", args: [], env: {}, url: "https://example.com/mcp", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }, oauth: null, enabled: true }, replaces: null },
  }],
  secrets: [{ id: "s1", label: "访问令牌", hint: "需要 repo 权限", help_url: null, variable: "GITHUB_TOKEN", configured: false }],
});
const side = call("call-side", "start_session", { kind: "session-proposal", title: "侧线问题", message: "查清侧线", context: "fresh", initiation: "own_initiative", background: BACKGROUND });
const nextStep = call("call-next", "offer_next_step", { kind: "next-step", ask: "继续吗？", replies: ["继续"], recap: "做完了" });
const write = call("call-write", "write_file", {
  kind: "file-changes",
  changes: [{ path: "a.ts", workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "created", insertions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+1\n", patchOmitted: null, net: { insertions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+1\n", patchOmitted: null } }],
});

/** 运行中的快照要稳住：`hold` 登记一个不推进的执行者，模拟后端不会把它当遗留 Run 续跑。 */
async function seed(request: APIRequestContext, state: FixtureState) {
  await request.post(`${origin}/__test__/seed-state`, { data: { sessionId: SESSION, state, hold: state.activity?.status === "running" } });
}

/** 同一条回复的某一刻：`status` 为运行中或挂起时没有结局；活动 Run 锁定发起配置，所以要给出真实的模型。 */
function replyAt(status: "running" | "suspended" | "completed", parts: FixturePart[]): FixtureState {
  const done = completedState(1, { id: "1", parts: [text("开始")] }, parts);
  if (status === "completed") return done;
  return { ...done, messages: done.messages.map((message) => ({ ...message, outcome: null })), activity: { ...done.activity!, status, endReason: null, launch: { modelConfigId: "demo/demo-model", reasoningEffort: null } } };
}

const footers = (page: Page) => page.evaluate(() => [...document.querySelectorAll('[data-slot="changes-card"], [data-slot="configuration-proposal-card"], [data-slot="session-proposals-card"], [data-slot="next-step-card"], [data-slot="next-step-trace"]')].map((el) => el.getAttribute("data-slot")));
const mark = (target: Locator) => target.evaluate((el) => { (el as HTMLElement & { probe?: boolean }).probe = true; });
const marked = (target: Locator) => target.evaluate((el) => (el as HTMLElement & { probe?: boolean }).probe === true);

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION, title: "主会话" } });
});

test("运行中填了一半：改动卡插到前面、下一步补在后面，密钥、焦点与展开都还在", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await seed(request, replyAt("running", [text("先提两件事"), write, configuration, side]));
  await page.goto(`/sessions/${SESSION}`);
  const card = page.locator('[data-slot="configuration-proposal-card"]');
  const row = page.locator('[data-slot="session-proposal-row"]');
  await expect(card).toBeVisible();
  expect(await footers(page)).toEqual(["configuration-proposal-card", "session-proposals-card"]);

  await row.getByRole("button", { name: /查清侧线/ }).click();
  await expect(row).toContainText("背景");
  const secret = card.getByLabel("访问令牌", { exact: true });
  await secret.fill("half-typed");
  await mark(secret);
  await mark(row);

  await seed(request, replyAt("running", [text("先提两件事"), write, configuration, side, nextStep, text("接着说")]));
  await expect(page.getByText("接着说")).toBeVisible();
  expect(await footers(page)).toEqual(["configuration-proposal-card", "session-proposals-card"]);

  await seed(request, replyAt("completed", [text("先提两件事"), write, configuration, side, nextStep, text("接着说", true)]));
  await expect(page.locator('[data-slot="changes-card"]')).toBeVisible();
  const order = await footers(page);
  expect(order.slice(0, 3)).toEqual(["changes-card", "configuration-proposal-card", "session-proposals-card"]);
  expect(order.at(-1)).toContain("next-step");
  await expect(secret).toHaveValue("half-typed");
  await expect(secret).toBeFocused();
  expect(await marked(secret)).toBe(true);
  expect(await marked(row)).toBe(true);
  await expect(row).toContainText("背景");
  expect(errors).toEqual([]);
});

for (const status of ["running", "suspended"] as const) {
  test(`${status === "running" ? "运行中" : "挂起时"}就能应用配置提议、处理另开会话，不必等回复结束`, async ({ page, request }) => {
    await seed(request, replyAt(status, [text("先提两件事"), write, configuration, side, nextStep]));
    await page.goto(`/sessions/${SESSION}`);
    const card = page.locator('[data-slot="configuration-proposal-card"]');
    await expect(card).toBeVisible();
    expect(await footers(page)).toEqual(["configuration-proposal-card", "session-proposals-card"]);
    await card.getByLabel("访问令牌", { exact: true }).fill("token");
    await card.getByRole("button", { name: "应用并验证" }).click();
    await expect(page.locator('[data-slot="configuration-proposal-applied"]')).toBeVisible();
    const row = page.locator('[data-slot="session-proposal-row"]');
    await row.getByRole("button", { name: "不要这个会话：侧线问题" }).click();
    await expect(row).toContainText("不再建议");
    expect((await readState(request, SESSION)).messages[1].composition!.sections.filter((section) => section.zone === "footer").map((section) => section.kind).slice(-2)).toEqual(["configuration", "proposals"]);
  });
}
