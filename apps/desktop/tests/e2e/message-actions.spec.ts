import { expect, test } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

test("撤回在途时仅提交一次且不显示误报，草稿恢复一次", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "撤回测试" } });
  await seedState(request, 42, completedState(1, { id: "u1", parts: [{ type: "text", text: "测试消息" }] }, [{ type: "text", text: "收到", finalReply: true }]));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let requests = 0;
  await page.route("**/sessions/42/messages/u1/withdraw", async (route) => {
    requests += 1;
    const number = requests;
    await gate;
    if (number === 1) await route.fulfill({ status: 200, json: {} });
    else await route.fulfill({ status: 409, json: { detail: { code: "WITHDRAW_TARGET_STALE", message: "只能撤回最新一条用户消息，请刷新后重试", retryable: false } } });
  });
  try {
    await page.goto("/sessions/42");
    const user = page.locator('[data-role="user"]');
    await user.hover();
    await user.getByRole("button", { name: "撤回" }).click();
    await expect.poll(() => requests).toBe(1);
    await user.getByText("测试消息").click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "撤回并放回输入框" })).toBeDisabled();
    expect.soft(requests).toBe(1);
  } finally { release(); }
  await expect(page.getByLabel("消息输入")).toHaveText("测试消息");
  const failed = page.getByText("撤回失败", { exact: true });
  await expect.soft(failed).not.toBeVisible();
  await expect(page.getByLabel("消息输入")).toHaveText("测试消息");
});

test("排队消息操作切走再回来仍只提交一次", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "原会话" } });
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 43, title: "另一会话" } });
  await seedState(request, 42, {
    title: "原会话", messages: [], messageOffset: 0, activity: null,
    queuedMessages: [{ id: "q-remount", role: "user", delivery: "next_run", origin: null, clientMessageId: null,
      source: null, parts: [{ type: "text", text: "等候操作的消息", status: "completed" }] }],
    terminal: { permissionMode: "request_approval", approvals: [] },
  });
  await page.addInitScript(() => window.localStorage.clear());

  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  const command = (req: import("@playwright/test").Request) => req.method() === "DELETE"
    && new URL(req.url()).pathname === "/sessions/42/queued-messages/q-remount";
  page.on("request", req => { if (command(req)) requests += 1; });
  await page.route("**/sessions/42/queued-messages/q-remount", async route => {
    await held;
    await route.continue();
  });
  try {
    await page.goto("/sessions/42");
    const queued = page.getByRole("region", { name: "排队消息" });
    await expect(queued).toContainText("等候操作的消息");
    await queued.getByRole("button", { name: "编辑", exact: true }).click();
    await expect.poll(() => requests).toBe(1);
    await page.getByRole("treeitem").filter({ hasText: "另一会话" }).click();
    await expect(page).toHaveURL(/\/sessions\/43$/);
    await page.getByRole("treeitem").filter({ hasText: "原会话" }).click();
    await expect(page).toHaveURL(/\/sessions\/42$/);
    await expect(queued).toContainText("等候操作的消息");
    await expect(queued.getByRole("button", { name: "删除", exact: true })).toBeDisabled();
    expect(requests).toBe(1);
  } finally {
    release();
  }
  await expect(page.getByLabel("消息输入")).toHaveText("等候操作的消息");
});
