import { expect, test } from "@playwright/test";

import { frontendLogs, openedSubscriptionCount } from "./frontend-logs";
import { API_ORIGIN, WEB_ORIGIN } from "./e2e-env";

/** Session 级业务命令端点：发送、撤回、恢复与用户决定（attach / state 不算命令）。 */
const SESSION_COMMAND_PATH = /\/sessions\/\d+\/(?:messages(?:\/[^/]+\/withdraw)?|resume|tool-calls\/[^/]+\/decision)$/;
function isSessionCommand(url: string): boolean {
  return SESSION_COMMAND_PATH.test(new URL(url).pathname);
}

test.beforeEach(async ({ request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
});

test("新会话页就是未开始的会话：选中工作区即转到它、不进侧栏；首条消息被拒后草稿回到输入框", async ({ page, request }) => {
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  await page.route(`${API_ORIGIN}/sessions/*/messages`, async (route) => {
    await route.fulfill({
      status: 400,
      contentType: "application/json",
      body: JSON.stringify({ detail: { error: { code: "INVALID_MESSAGE", message: "测试拒绝新会话", retryable: true } } }),
    });
  });

  await page.goto("/");
  await expect(page.getByText("先在上方选择一个工作区")).toBeVisible();
  await page.getByRole("button", { name: "选择工作区" }).click();
  await page.getByRole("option", { name: /demo/ }).click();
  // 新会话页的观感不变，背后是这个工作区未开始的会话。
  await expect(page).toHaveURL(`${WEB_ORIGIN}/sessions/42`);
  await expect(page.getByRole("heading", { name: /想做什么/ })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "选择模型" })).toContainText("demo-model");
  await expect(page.getByRole("navigation").getByRole("link", { name: /新会话/ })).toHaveCount(0);
  expect(await (await request.get(`${API_ORIGIN}/workspaces/7/sessions`)).json()).toMatchObject([{ session_id: 42, unstarted: true }]);

  await page.getByLabel("消息输入").fill("保留这段输入");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByRole("dialog")).toContainText("测试拒绝新会话");
  await page.getByRole("dialog").getByRole("button").first().click();
  await expect(page.getByLabel("消息输入")).toHaveText("保留这段输入");
  await expect(page.getByRole("heading", { name: /想做什么/ })).toBeVisible();

  // 再点「新会话」回到的还是它，不会再建一个。
  await page.getByRole("button", { name: "新会话" }).first().click();
  await expect(page).toHaveURL(`${WEB_ORIGIN}/sessions/42`);
});

test("新会话页打开终端：它就是会话页的终端；发出首条消息后会话进侧栏，终端还在", async ({ page, request }) => {
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  await page.goto("/");
  await page.getByRole("button", { name: "选择工作区" }).click();
  await page.getByRole("option", { name: /demo/ }).click();
  await expect(page).toHaveURL(`${WEB_ORIGIN}/sessions/42`);
  await page.getByLabel("消息输入").fill("先写一半");

  await page.getByRole("button", { name: /^终端，/ }).click();
  await expect(page.getByRole("region", { name: "终端工作台" })).toBeVisible();
  await expect(page.locator('[data-terminal-session="term-1"] .xterm-rows')).toContainText("term-1 $");
  await expect(page.getByRole("heading", { name: /想做什么/ })).toBeVisible();
  await expect(page.getByLabel("消息输入")).toHaveText("先写一半");

  await page.getByLabel("消息输入").fill("你好");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.locator('[data-role="user"]').getByText("你好", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: /想做什么/ })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "终端工作台" })).toBeVisible();
  await expect.poll(async () => (await request.get(`${API_ORIGIN}/workspaces/7/sessions`)).json()).toMatchObject([{ session_id: 42, unstarted: false, title: "你好" }]);
  await expect(page.getByRole("navigation", { name: "工作区会话列表" }).getByRole("treeitem").filter({ hasText: "你好" })).toBeVisible();
});

test("新建会话请求、Assistant Transport 流和增量 UI 均正常工作", async ({ page, request }) => {
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  const assistantRequests: Array<{ url: string; body: Record<string, unknown>; status: number }> = [];
  page.on("response", (response) => {
    if (!isSessionCommand(response.url())) return;
    const body = (response.request().postDataJSON() ?? {}) as Record<string, unknown>;
    assistantRequests.push({ url: response.url(), body, status: response.status() });
  });
  await page.route(`${API_ORIGIN}/configuration/model-connections`, async (route) => {
    await route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ path: "/models.json", connections: [{
        connection_id: "demo",
        name: "Demo",
        protocol: "openai",
        base_url: "https://api.example.com",
        api_key: "test-api-key",
        models: [{
          config_id: "demo/demo-model",
          connection_id: "demo",
          model_name: "demo-model",
          context_window_k: 128,
          effort_levels: [],
          supports_image: false,
        }],
      }] }),
    });
  });

  await page.goto("/");
  await expect(page.getByText("demo").first()).toBeVisible();
  await page.getByRole("button", { name: "选择工作区" }).click();
  await page.getByRole("option", { name: /demo/ }).click();
  await expect(page).toHaveURL(/\/sessions\/42$/);
  await expect(page.getByRole("combobox", { name: "选择模型" })).toContainText("demo-model");
  await page.getByLabel("消息输入").fill("你好");
  await page.getByRole("button", { name: "发送", exact: true }).click();

  await expect.poll(() => assistantRequests.length).toBe(1);
  // 创建后的自动目录同步必须显示新会话，且不能替换 Assistant 会话或中断流。
  await expect(page.getByRole("navigation", { name: "工作区会话列表" }).getByRole("treeitem").filter({ hasText: "你好" })).toBeVisible();
  await expect(page.getByRole("button", { name: "刷新工作区" })).toHaveCount(0);
  expect(assistantRequests[0]?.status).toBe(200);
  expect(assistantRequests[0]?.url).toMatch(/\/sessions\/42\/messages$/);
  expect(assistantRequests[0]?.body).toMatchObject({
    message: { role: "user", parts: [{ type: "text", text: "你好" }] },
    modelConfigId: "demo/demo-model",
  });
  await expect(page.locator('[data-role="user"]').getByText("你好", { exact: true })).toBeVisible();
  await expect(page.getByText("streaming response", { exact: true }).first()).toBeVisible();
  await expect(page.locator('[data-slot="prose-part"]').first()).toContainText("streaming response");
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();

  const messageInput = page.getByLabel("消息输入");
  const secondResponsePromise = page.waitForResponse((response) => (
    response.url().endsWith("/sessions/42/messages") && response.request().method() === "POST"
  ));
  await messageInput.fill("请继续");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();
  await secondResponsePromise;
  const streamLogUrl = `${API_ORIGIN}/__test__/last-stream`;
  // 订阅不随 Run 结束关闭：以第二个回合的回复写入结局作为本次输出结束。
  await expect.poll(async () => (await request.get(streamLogUrl)).text()).toContain('"turn":2,"inherited":false,"clientMessageId":null,"outcome":{"status":"completed"');
  const streamBody = await (await request.get(streamLogUrl)).text();
  await expect.poll(() => assistantRequests.length).toBe(2);
  expect(assistantRequests[1]?.status).toBe(200);
  expect(assistantRequests[1]?.url).toMatch(/\/sessions\/42\/messages$/);
  expect(assistantRequests[1]?.body.state).toBeUndefined();
  expect(streamBody).toContain('"kind":"mutation"');
  expect(streamBody).toContain('"kind":"append-text"');
  expect(streamBody).toContain("streaming response");

  const logs = await frontendLogs(page);
  expect(logs.filter((entry) => entry.event === "assistant_runtime_unmounted")).toHaveLength(0);
  // Session 页面只建立一条长订阅：两轮输出都经它到达，命令返回不再重新 attach；运行期间订阅
  // 若被断开再重连，会多出一条已建立的订阅。
  expect(await openedSubscriptionCount(page)).toBe(1);
  expect(logs.filter((entry) => entry.event === "assistant_transport_subscription_closed")).toHaveLength(0);
  const settled = logs.filter((entry) => entry.event === "assistant_activity_settled");
  expect(settled.length).toBeGreaterThanOrEqual(1);
  expect(settled.at(-1)?.data?.status).toBe("completed");
});

test("会话页面重挂载时自动恢复未结束的 run", async ({ page, request }) => {
  await page.addInitScript(() => {
    window.localStorage.clear();
  });

  await request.post(`${API_ORIGIN}/__test__/seed-running`, {
    data: { text: "恢复测试" },
  });

  const resumeResponse = page.waitForResponse((response) => (
    response.url().endsWith("/sessions/42/assistant/attach") && response.request().method() === "POST"
  ));
  await page.goto("/sessions/42");
  await expect(page.locator('[data-role="user"]').getByText("恢复测试", { exact: true })).toBeVisible();
  await expect(page.getByTestId("run-usage-display")).toHaveText("用量统计中…");
  await resumeResponse;
  await expect(page.getByText("resumed", { exact: true })).toBeVisible();
  await expect(page.getByText("resumed response", { exact: true })).toBeVisible();
  await expect.poll(async () => (await request.get(`${API_ORIGIN}/__test__/last-stream`)).text()).toContain('"outcome":{"status":"completed"');
});

test("不同 session 的 Assistant Transport 会话与消息互相隔离", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 100, title: "会话100" } });
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 101, title: "会话101" } });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });

  await page.goto("/sessions/100");
  await expect(page.getByLabel("消息输入")).toBeVisible();
  await page.getByLabel("消息输入").fill("session-100-message");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("session-100-message", { exact: true })).toBeVisible();
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();

  await page.goto("/sessions/101");
  await expect(page.getByLabel("消息输入")).toBeVisible();
  await expect(page.getByText("session-100-message", { exact: true })).toHaveCount(0);
  await page.getByLabel("消息输入").fill("session-101-message");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("session-101-message", { exact: true })).toBeVisible();
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();
  await expect(page.getByText("session-100-message", { exact: true })).toHaveCount(0);

  await page.goto("/sessions/100");
  await expect(page.getByText("session-100-message", { exact: true })).toBeVisible();
  await expect(page.getByText("session-101-message", { exact: true })).toHaveCount(0);
});

test("停止按钮通过后端取消当前 run，且不会复用后续命令", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 102, title: "会话102" } });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });

  const assistantRequests: Array<{ url: string; body: Record<string, unknown>; status: number }> = [];
  page.on("response", (response) => {
    if (!isSessionCommand(response.url())) return;
    assistantRequests.push({
      url: response.url(),
      body: (response.request().postDataJSON() ?? {}) as Record<string, unknown>,
      status: response.status(),
    });
  });

  await page.goto("/sessions/102");
  await expect(page.getByLabel("消息输入")).toBeVisible();
  await expect.poll(() => openedSubscriptionCount(page)).toBe(1);
  await page.getByLabel("消息输入").fill("cancel-me");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("stream", { exact: true })).toBeVisible();
  const cancelResponse = page.waitForResponse((response) => (
    /\/sessions\/\d+\/cancel$/.test(new URL(response.url()).pathname)
    && response.request().method() === "POST"
  ));
  await page.getByRole("button", { name: "停止" }).click();
  await expect((await cancelResponse).status()).toBe(202);
  await expect(page.getByRole("button", { name: "继续运行" })).toBeVisible();
  // 停止是 Session 命令：不关闭订阅，终态经同一条长订阅到达。
  expect(await openedSubscriptionCount(page)).toBe(1);
  expect(assistantRequests).toHaveLength(1);

  // A cold Assistant runtime must derive the same business-resume action from the
  // canonical cancelled snapshot, rather than relying on the optimistic local state.
  await page.reload();
  await expect(page.getByText("cancel-me", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "继续运行" })).toBeVisible();
  await expect.poll(() => openedSubscriptionCount(page)).toBe(1);

  const resumeResponse = page.waitForResponse((response) => (
    response.url().endsWith("/sessions/102/resume") && response.request().method() === "POST"
  ));
  await page.getByRole("button", { name: "继续运行" }).click();
  await expect((await resumeResponse).status()).toBe(200);
  await expect(page.getByText("resumed response", { exact: true })).toBeVisible();
  // 业务恢复只投递命令：续跑输出经已有订阅到达，不再额外 attach。
  expect(await openedSubscriptionCount(page)).toBe(1);
  await expect.poll(() => assistantRequests.length).toBe(2);
  expect(assistantRequests[1]?.url).toMatch(/\/sessions\/102\/resume$/);

  await page.goto("/sessions/102");
  await expect(page.getByText("cancel-me", { exact: true })).toBeVisible();
  expect(assistantRequests).toHaveLength(2);
  await page.getByLabel("消息输入").fill("after-stop");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("after-stop", { exact: true })).toHaveCount(1);
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();
  await expect.poll(() => assistantRequests.length).toBe(3);
  expect(assistantRequests[2]?.url).toMatch(/\/sessions\/102\/messages$/);
  await page.reload();
  await expect(page.getByText("after-stop", { exact: true })).toHaveCount(1);
  await expect.poll(() => assistantRequests.length).toBe(3);

  const logs = await frontendLogs(page);
  expect(logs.filter((entry) => entry.event === "assistant_runtime_unmounted")).toHaveLength(0);
});

test("不可恢复时继续运行被同步拒绝，提示错误并复位按钮", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 105, title: "拒绝恢复" } });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  await page.goto("/sessions/105");
  await page.getByLabel("消息输入").fill("cancel-then-reject");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("stream", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "停止" }).click();
  await expect(page.getByRole("button", { name: "继续运行" })).toBeVisible();

  // 快照仍说可恢复、后端却已判定不可恢复（如别处刚撤回了最后一个回合）：恢复命令以 409 RUN_NOT_RESUMABLE 同步拒绝。
  await page.route(`${API_ORIGIN}/sessions/105/resume`, route => route.fulfill({
    status: 409, contentType: "application/json",
    body: JSON.stringify({ detail: { error: { code: "RUN_NOT_RESUMABLE", message: "当前运行不可恢复", retryable: true } } }),
  }));
  await page.getByRole("button", { name: "继续运行" }).click();
  await expect(page.getByText("当前运行不可恢复", { exact: true })).toBeVisible();
  // 被拒即复位按钮，不等 15 秒的无响应超时（expect 默认 5 秒内必须完成）。
  await expect(page.getByRole("button", { name: "继续运行" })).toBeEnabled();

  // 同样的原因再被拒一次：每次拒绝各自提示，按钮照样复位。
  // 报错 toast 在右下角，入场后盖住输入框的按钮；按用户的做法先关掉它再点，否则能否点到取决于入场动画的时机。
  const rejectToast = page.locator("[data-sonner-toast]").filter({ hasText: "当前运行不可恢复" });
  await rejectToast.locator("[data-close-button]").click();
  await expect(rejectToast).toHaveCount(0);
  await page.getByRole("button", { name: "继续运行" }).click();
  await expect(page.getByRole("button", { name: "正在继续运行" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "继续运行" })).toBeEnabled();
  const logs = await frontendLogs(page);
  expect(logs.filter((entry) => entry.event === "composer_resume_failed")).toHaveLength(2);
});

test("取消后订阅断开时，前端有限重连并解除停止状态", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 103, title: "取消流断开" } });
  await request.post(`${API_ORIGIN}/__test__/drop-next-cancel-stream`);
  await page.addInitScript(() => {
    window.localStorage.clear();
  });

  const attachRequests: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/assistant/attach") && request.method() === "POST") attachRequests.push(request.url());
  });

  await page.goto("/sessions/103");
  await expect(page.getByLabel("消息输入")).toBeVisible();
  await page.getByLabel("消息输入").fill("cancel-with-dropped-stream");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("stream", { exact: true })).toBeVisible();
  const attachesBeforeCancel = attachRequests.length;
  const cancelResponse = page.waitForResponse((response) => (
    /\/sessions\/\d+\/cancel$/.test(new URL(response.url()).pathname)
    && response.request().method() === "POST"
  ));
  await page.getByRole("button", { name: "停止" }).click();
  await expect((await cancelResponse).status()).toBe(202);

  // 订阅意外断开进入有限重连：重开订阅的 full 帧带回已取消的终态。
  await expect.poll(() => attachRequests.length).toBeGreaterThan(attachesBeforeCancel);
  await expect(page.getByRole("button", { name: "继续运行" })).toBeVisible();
  await expect(page.getByRole("button", { name: "正在停止" })).toHaveCount(0);
});

test("撤回入口只给最新用户消息：撤回后内容放回输入框，改完照常发送", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 103, title: "会话103" } });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });

  const assistantRequests: Array<{ url: string; body: Record<string, unknown>; status: number }> = [];
  page.on("response", (response) => {
    if (!isSessionCommand(response.url())) return;
    assistantRequests.push({ url: response.url(), body: (response.request().postDataJSON() ?? {}) as Record<string, unknown>, status: response.status() });
  });

  await page.goto("/sessions/103");
  const send = async (text: string) => {
    const nextRequestCount = assistantRequests.length + 1;
    await page.getByLabel("消息输入").fill(text);
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("streaming response", { exact: true }).last()).toBeVisible();
    await expect.poll(() => assistantRequests.length).toBe(nextRequestCount);
    await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();
  };
  await send("first");
  await send("second");

  const userMessages = page.locator('[data-role="user"]');
  const followingAssistant = page.locator('[data-role="assistant"]').first();
  // 先滚到可见再测量：否则 hover 自带的 scrollIntoView 会被误判为悬停导致的布局位移。
  await userMessages.nth(0).scrollIntoViewIfNeeded();
  const followingAssistantBeforeHover = await followingAssistant.boundingBox();
  await userMessages.nth(0).hover();
  await expect(userMessages.nth(0).getByRole("button", { name: "撤回" })).toHaveCount(0);
  await expect(userMessages.nth(0).getByRole("button", { name: "复制" })).toBeVisible();
  const followingAssistantAfterFirstHover = await followingAssistant.boundingBox();
  expect(followingAssistantBeforeHover).not.toBeNull();
  expect(followingAssistantAfterFirstHover?.y).toBe(followingAssistantBeforeHover?.y);
  await userMessages.last().hover();
  const withdrawButton = userMessages.last().getByRole("button", { name: "撤回" });
  await expect(withdrawButton).toBeVisible();
  const withdrawResponse = page.waitForResponse((response) => (
    response.url().endsWith("/sessions/103/messages/user-2/withdraw") && response.request().method() === "POST"
  ));
  await withdrawButton.click();
  await expect((await withdrawResponse).status()).toBe(200);

  // 撤回移出这一回合，内容回到主输入框；撤回本身不开新 Run，也不带请求体。
  await expect(userMessages).toHaveCount(1);
  const composer = page.getByLabel("消息输入");
  await expect(composer).toHaveText("second");
  expect(assistantRequests[2]?.body).toEqual({});

  await composer.fill("second-edited");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("second-edited", { exact: true })).toBeVisible();
  await expect.poll(() => assistantRequests.length).toBe(4);
  expect(assistantRequests[3]?.url).toMatch(/\/sessions\/103\/messages$/);
  expect(assistantRequests[3]?.body).toMatchObject({ message: { parts: [{ type: "text", text: "second-edited" }] } });
});

test("撤回被拒时消息保留、输入框不动", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 104, title: "会话104" } });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });

  await page.goto("/sessions/104");
  await page.getByLabel("消息输入").fill("withdraw-failure");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "发送", exact: true })).toBeVisible();

  const composer = page.getByLabel("消息输入");
  await composer.fill("keep draft");
  const latestUser = page.locator('[data-role="user"]').last();
  await latestUser.hover();
  const failure = page.waitForResponse((response) => (
    response.url().endsWith("/sessions/104/messages/user-1/withdraw") && response.request().method() === "POST"
  ));
  await latestUser.getByRole("button", { name: "撤回" }).click();
  await expect((await failure).status()).toBe(409);

  await expect(page.getByText("撤回失败")).toBeVisible();
  await expect(page.locator('[data-role="user"]')).toHaveCount(1);
  await expect(composer).toHaveText("keep draft");
});

test("attach 被拒后进入有限重连，订阅恢复后继续接收输出", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 106, title: "重连" } });
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  await page.goto("/sessions/106");
  // 订阅建立后才注入失败：挂载期间 StrictMode 多发的那次 attach 会吃掉注入（见 fail-next-attach）。
  await expect.poll(() => openedSubscriptionCount(page)).toBe(1);
  const attachStatuses: number[] = [];
  page.on("response", (response) => {
    if (response.url().endsWith("/sessions/106/assistant/attach")) attachStatuses.push(response.status());
  });
  await request.post(`${API_ORIGIN}/__test__/fail-next-attach`);
  await request.post(`${API_ORIGIN}/__test__/drop-subscriptions`, { data: { sessionId: 106 } });

  // 断流 → 重连被拒（503）→ 再次重连成功；两次结束都交给有限重连，不需要用户介入。
  await expect.poll(() => openedSubscriptionCount(page)).toBe(2);
  expect(attachStatuses).toEqual([503, 200]);
  const logs = await frontendLogs(page);
  expect(logs.filter((entry) => entry.event === "assistant_transport_subscription_closed")).toHaveLength(2);
  expect(logs.filter((entry) => entry.event === "assistant_transport_reconnect_exhausted")).toHaveLength(0);

  await page.getByLabel("消息输入").fill("after-reconnect");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();
  expect(attachStatuses).toEqual([503, 200]);
});

test("还没有工作区：标题目录段是「文件夹」占位，输入框位置是拖入或选择文件夹的入口，拖入的不是文件夹就在框里提示", async ({ page }) => {
  await page.addInitScript(() => {
    window.localStorage.clear();
  });
  await page.route(`${API_ORIGIN}/workspaces`, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({ contentType: "application/json", body: "[]" });
  });

  await page.goto("/");
  const heading = page.getByRole("heading", { name: /想做什么/ });
  await expect(heading.getByRole("button", { name: "文件夹" })).toBeVisible();
  const dropZone = page.getByRole("button", { name: "添加工作区：拖入文件夹，或点击选择" });
  await expect(dropZone).toBeVisible();

  // 拖着文件经过时换成「松开」提示；拖入普通文件被挡下，提示留在框里，不发请求。
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(new File(["x"], "notes.txt", { type: "text/plain" }));
    return data;
  });
  await dropZone.dispatchEvent("dragenter", { dataTransfer: transfer });
  await expect(page.getByText("松开以添加工作区")).toBeVisible();
  await dropZone.dispatchEvent("drop", { dataTransfer: transfer });
  await expect(dropZone.getByRole("alert")).toHaveText("只能添加文件夹");
  await expect(page.getByText("松开以添加工作区")).toHaveCount(0);
});
