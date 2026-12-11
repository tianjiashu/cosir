import { expect, test } from "@playwright/test";
import { API_ORIGIN as origin } from "./e2e-env";
import { seedState } from "./transport-fixtures";

const SESSION = 42;
const OTHER = 43;

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION, title: "甲会话" } });
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: OTHER, title: "乙会话" } });
});

test("发送在途时切走 Session，被拒后内容回到原 Session 的输入框并有提示", async ({ page, request }) => {
  await seedState(request, SESSION, {
    title: "甲会话",
    messages: [
      { id: "u-1", role: "user", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: "第一个问题", status: "completed" }] },
      { id: "assistant-turn-1", role: "assistant", turn: 1, inherited: false, origin: null, clientMessageId: null, outcome: null, parts: [{ type: "text", text: "正在处理", status: "running" }] },
    ],
    activity: { modelActivity: null, turn: 1, resumable: false, status: "suspended", endReason: null, error: null, launch: { modelConfigId: "demo/demo-model", reasoningEffort: null }, startedAt: "2026-10-27T00:00:00.000Z" },
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(`**/sessions/${SESSION}/messages`, async (route) => {
    await gate;
    await route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ detail: { code: "TEST_REJECTED", message: "测试拒绝" } }) });
  });
  await page.goto(`/sessions/${SESSION}`);
  await expect(page.getByText("正在处理", { exact: true })).toBeVisible();
  await page.getByLabel("消息输入").fill("这是一段写了很久的消息");
  const sent = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname === `/sessions/${SESSION}/messages`);
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await sent;
  await page.getByRole("treeitem").filter({ hasText: "乙会话" }).click();
  await expect(page).toHaveURL(/\/sessions\/43$/);

  release();
  // 用户已离开：不抢占当前页面，用 toast 说明内容回到了哪里。
  await expect(page.getByText("发送失败，内容已放回「甲会话」的输入框")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByRole("treeitem").filter({ hasText: "甲会话" }).click();
  await expect(page).toHaveURL(/\/sessions\/42$/);
  await expect(page.getByLabel("消息输入")).toContainText("这是一段写了很久的消息");
});
