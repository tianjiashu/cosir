import { expect, test, type Page } from "@playwright/test";

import { CLAUDE_MODELS, FILE_PATH, ROOT, claude, contractViolations, demo, mockModelBackend, resetContractViolations, type Connection } from "./model-config-backend";

// 模拟后端校验每个请求体：任何不符合契约的请求都让用例失败。
test.beforeEach(() => resetContractViolations());
test.afterEach(() => { expect(contractViolations()).toEqual([]); });

test("新建连接：Shift 连选多个模型，测试并保存只存通过的，失败的留在编辑卡里改完再提交", async ({ page }, testInfo) => {
  const { calls, failing } = mockModelBackend(page, [], {
    failing: new Set(["qwen-bad"]),
    discovered: ["qwen-a", "qwen-b", "qwen-c", "qwen-d", "qwen-bad"],
    vendorMessage: "The model `qwen-bad` does not exist or you do not have access to it.",
  });

  await page.goto("/configuration/models");
  await expect(page.getByText("还没有模型连接")).toBeVisible();
  await page.getByRole("button", { name: "添加连接" }).click();
  const editor = page.getByRole("region", { name: "添加连接" });
  await editor.getByLabel("连接名称").fill("Packy");
  await editor.getByLabel("API Base URL").fill("https://packy.example/v1");
  await editor.getByLabel("API Key", { exact: true }).fill("sk-packy");

  const picker = editor.getByRole("group", { name: "可选模型" });
  await picker.getByRole("checkbox", { name: "qwen-a" }).click();
  await picker.getByRole("checkbox", { name: "qwen-c" }).click({ modifiers: ["Shift"] });
  await picker.getByRole("checkbox", { name: "qwen-bad" }).click();
  await expect(picker.getByRole("checkbox", { checked: true })).toHaveCount(4);
  await expect(editor.getByText("已选 4 个模型")).toBeVisible();

  // 能力只剩上下文窗口与「图片输入」，后者带一句说明；思考、推理强度不再是开关。
  await expect(editor.getByText("不勾时带图的消息会被拦下")).toBeVisible();
  await expect(editor.getByRole("checkbox", { name: /思考|推理强度/ })).toHaveCount(0);
  // 统一设置把取值应用到全部已选模型。
  await editor.getByRole("button", { name: "统一设置" }).click();
  await editor.getByLabel("统一设置 图片输入").check();
  await editor.getByRole("button", { name: "应用到全部 4 个" }).click();
  await expect(editor.getByLabel("qwen-b 图片输入")).toBeChecked();
  await page.screenshot({ path: testInfo.outputPath("model-picker.png"), fullPage: true });

  await editor.getByRole("button", { name: "测试并保存 4 个模型" }).click();
  // 失败的那一行：受控文案之下再给一行厂商原话。
  await expect(editor.getByText("模型不存在")).toBeVisible();
  await expect(editor.getByText("The model `qwen-bad` does not exist or you do not have access to it.")).toBeVisible();
  expect(calls.tests.map((body) => body.api_key)).toEqual(["sk-packy", "sk-packy", "sk-packy", "sk-packy"]);
  expect(calls.writes).toEqual([{
    method: "POST",
    path: ROOT,
    body: expect.objectContaining({
      name: "Packy",
      protocol: "openai",
      // 接口没报能力：每个模型只提交这三个字段，不带强度档位（后端写入固定档位）。
      models: ["qwen-a", "qwen-b", "qwen-c"].map((model_name) => ({ model_name, context_window_k: 128, supports_image: true })),
    }),
  }]);
  expect(calls.tests.find((body) => body.model_name === "qwen-a")).toEqual({ protocol: "openai", base_url: "https://packy.example/v1", api_key: "sk-packy", model_name: "qwen-a", context_window_k: 128, supports_image: true });
  const card = page.getByRole("region", { name: "连接 Packy" });
  await expect(card.getByText("3 个模型")).toBeVisible();
  await expect(card.getByText("OpenAI", { exact: true })).toBeVisible();
  await expect(card.getByText("128K · 图片 · 强度 3 档")).toHaveCount(3);
  await expect(editor.getByLabel("连接名称")).toBeDisabled();
  await expect(picker.getByRole("checkbox", { name: /qwen-a/ })).toBeDisabled();

  // 失败的模型留在卡里：改好后再提交，追加到刚建出的连接下。
  failing.clear();
  await editor.getByRole("button", { name: "测试并保存 1 个模型" }).click();
  await expect(editor).toHaveCount(0);
  expect(calls.writes.at(-1)).toMatchObject({ method: "POST", path: `${ROOT}/packy/models` });
  await expect(card.getByText("4 个模型")).toBeVisible();
});

test("OpenAI 接口报了能力：选中即按接口预填、仍可修改，提交带上接口报的档位；没报的模型照旧由用户填", async ({ page }) => {
  const { calls } = mockModelBackend(page, [], {
    discovered: [
      { model_name: "deepseek-v4-pro", display_name: "DeepSeek-V4-Pro", context_window_k: 1048, supports_image: false, effort_levels: ["low", "high", "max"] },
      { model_name: "deepseek-flash", display_name: "DeepSeek-V4.1-Flash", context_window_k: 1048, supports_image: true, effort_levels: ["low", "high"] },
      "plain-model",
    ],
  });
  await page.goto("/configuration/models");
  await page.getByRole("button", { name: "添加连接" }).click();
  const editor = page.getByRole("region", { name: "添加连接" });
  await editor.getByLabel("连接名称").fill("DeepSeek");
  await editor.getByLabel("API Base URL").fill("https://api.deepseek.com");
  await editor.getByLabel("API Key", { exact: true }).fill("sk-ds");

  const picker = editor.getByRole("group", { name: "可选模型" });
  await picker.getByRole("checkbox", { name: "DeepSeek-V4-Pro" }).click();
  await picker.getByRole("checkbox", { name: "DeepSeek-V4.1-Flash" }).click();
  await picker.getByRole("checkbox", { name: "plain-model" }).click();
  // 预填：上下文与图片取接口报的；没报的模型用默认值。都还能改（仍可手动输入模型名）。
  await expect(editor.getByLabel("deepseek-v4-pro 上下文窗口")).toHaveValue("1048");
  await expect(editor.getByLabel("deepseek-v4-pro 图片输入")).not.toBeChecked();
  await expect(editor.getByLabel("deepseek-flash 图片输入")).toBeChecked();
  await expect(editor.getByLabel("plain-model 上下文窗口")).toHaveValue("128");
  await expect(editor.getByLabel("手动输入模型名称")).toBeVisible();
  await editor.getByLabel("deepseek-flash 上下文窗口").fill("1000");

  await editor.getByRole("button", { name: "测试并保存 3 个模型" }).click();
  await expect(editor).toHaveCount(0);
  expect(calls.writes).toEqual([{
    method: "POST",
    path: ROOT,
    body: {
      name: "DeepSeek",
      protocol: "openai",
      base_url: "https://api.deepseek.com",
      api_key: "sk-ds",
      models: [
        { model_name: "deepseek-v4-pro", context_window_k: 1048, supports_image: false, effort_levels: ["low", "high", "max"] },
        { model_name: "deepseek-flash", context_window_k: 1000, supports_image: true, effort_levels: ["low", "high"] },
        { model_name: "plain-model", context_window_k: 128, supports_image: false },
      ],
    },
  }]);
  const card = page.getByRole("region", { name: "连接 DeepSeek" });
  await expect(card.getByText("1M · 图片 · 强度 2 档")).toBeVisible();
  await expect(card.getByText("1048K · 强度 3 档")).toBeVisible();
});

test("已有连接：添加模型时标出已添加，改 Key 先测试再保存，模型能力在行内编辑", async ({ page }, testInfo) => {
  const { calls } = mockModelBackend(page, [demo], { discovered: ["demo-model", "other-model"] });

  await page.goto("/configuration/models");
  // 配置文件路径不占页头：标题旁的按钮悬停显示、点击复制。
  await expect(page.getByRole("button", { name: new RegExp(FILE_PATH.replaceAll(".", "\\.")) })).toBeVisible();
  const card = page.getByRole("region", { name: "连接 Demo" });
  await card.getByRole("button", { name: "添加模型" }).click();
  const editor = page.getByRole("region", { name: "给「Demo」添加模型" });
  await expect(editor.getByRole("checkbox", { name: /demo-model/ })).toBeDisabled();
  await editor.getByRole("checkbox", { name: "other-model" }).click();
  await editor.getByRole("button", { name: "测试并保存 1 个模型" }).click();
  await expect(card.getByText("2 个模型")).toBeVisible();
  expect(calls.writes.at(-1)).toMatchObject({ method: "POST", path: `${ROOT}/demo/models` });

  await card.getByRole("button", { name: "编辑连接 Demo" }).click();
  const apiKeyField = card.locator("label").filter({ hasText: "API Key" });
  await expect(apiKeyField.locator('input[type="password"]')).toHaveValue("test-api-key");
  await apiKeyField.getByRole("button", { name: "显示 API Key" }).click();
  await apiKeyField.locator('input[type="text"]').fill("rotated-key");
  await expect(card.getByText("保存前会用「demo-model」测试一次")).toBeVisible();
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect(page.getByText("连接已保存", { exact: true })).toBeVisible();
  expect(calls.tests.at(-1)).toMatchObject({ api_key: "rotated-key", model_name: "demo-model" });
  expect(calls.writes.at(-1)).toEqual({ method: "PUT", path: `${ROOT}/demo`, body: { api_key: "rotated-key" } });

  await card.getByRole("button", { name: "编辑模型 demo-model" }).click();
  await card.getByLabel("demo-model 图片输入").check();
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect(card.getByText("128K · 图片 · 强度 3 档")).toBeVisible();
  expect(calls.writes.at(-1)).toMatchObject({ method: "PUT", path: `${ROOT}/demo/models/demo-model`, body: { supports_image: true } });
  await card.getByText("other-model").hover();
  await page.screenshot({ path: testInfo.outputPath("model-connections.png"), fullPage: true });
});

test("模型发现失败时在可选模型区域写明原因与厂商原话；成功但没有模型才说接口没有返回列表", async ({ page }) => {
  const backend = mockModelBackend(page, [], {
    discoveryFailure: {
      error_code: "model_auth_failed",
      error_message: "鉴权失败，请检查 API Key 是否正确且有权访问该模型",
      vendor_message: "Incorrect API key provided: sk-wrong. You can find your API key at https://platform.example/account/api-keys.",
    },
  });
  await page.goto("/configuration/models");
  await page.getByRole("button", { name: "添加连接" }).click();
  const editor = page.getByRole("region", { name: "添加连接" });
  await editor.getByLabel("API Base URL").fill("https://packy.example/v1");
  await editor.getByLabel("API Key", { exact: true }).fill("sk-wrong");

  const picker = editor.getByRole("group", { name: "可选模型" });
  await expect(picker.getByText("鉴权失败，请检查 API Key 是否正确且有权访问该模型")).toBeVisible();
  const vendor = picker.getByText(/Incorrect API key provided/);
  await expect(vendor).toBeVisible();
  // 厂商原话可选中复制、长句折行不撑宽。
  await expect(vendor).toHaveCSS("user-select", "text");
  expect(await picker.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await expect(picker.getByText("接口没有返回模型")).toHaveCount(0);
  // 发现失败不阻断手动输入。
  await expect(editor.getByLabel("手动输入模型名称")).toBeEnabled();

  // 换了 Key 重新发现：成功但目录为空。
  backend.discovery.failure = null;
  await editor.getByLabel("API Key", { exact: true }).fill("sk-right");
  await expect(picker.getByText("接口没有返回模型，可在下方手动输入")).toBeVisible();
  await expect(picker.getByText("鉴权失败")).toHaveCount(0);
});

test("编辑连接与编辑模型时测试失败：受控文案之下给出厂商原话", async ({ page }) => {
  mockModelBackend(page, [demo], { failing: new Set(["demo-model"]), vendorMessage: "This model requires 30-day data retention to be enabled." });
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });

  await card.getByRole("button", { name: "编辑模型 demo-model" }).click({ force: true });
  await card.getByLabel("demo-model 图片输入").check();
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect(card.getByText("测试未通过：模型不存在")).toBeVisible();
  await expect(card.getByText("This model requires 30-day data retention to be enabled.")).toBeVisible();
  await card.getByRole("button", { name: "取消" }).click();
  await page.getByRole("button", { name: "放弃修改" }).click();

  await card.getByRole("button", { name: "编辑连接 Demo" }).click();
  await card.getByLabel("API Key", { exact: true }).fill("rotated-key");
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect(card.getByRole("alert")).toContainText("用「demo-model」测试未通过：模型不存在");
  await expect(card.getByRole("alert")).toContainText("This model requires 30-day data retention to be enabled.");
});

test("Anthropic 添加连接：预填官方地址可改，能力按接口预填、仍可修改，也能手填模型名（与 OpenAI 同一套表单）", async ({ page }, testInfo) => {
  const { calls } = mockModelBackend(page, []);
  await page.goto("/configuration/models");
  await page.getByRole("button", { name: "添加连接" }).click();
  const editor = page.getByRole("region", { name: "添加连接" });
  const protocol = editor.getByRole("group", { name: "接口协议" });
  await expect(protocol.getByRole("button", { name: "OpenAI", exact: true })).toHaveAttribute("aria-pressed", "true");
  await protocol.getByRole("button", { name: "Anthropic" }).click();

  // 地址预填官方地址（兼容地址直接改掉）；名称不预填；手动输入与 OpenAI 一样始终在。
  await expect(editor.getByLabel("API Base URL")).toHaveValue("https://api.anthropic.com");
  await expect(editor.getByLabel("连接名称")).toHaveValue("");
  await expect(editor.getByLabel("手动输入模型名称")).toBeVisible();

  // 没填 Key 不发现；缺什么不再写成一行文字，只在禁用的按钮上悬停提示。
  const picker = editor.getByRole("group", { name: "可选模型" });
  await expect(picker.getByText("填好地址和 Key 后自动获取模型")).toBeVisible();
  await page.waitForTimeout(700);
  expect(calls.discoveries).toEqual([]);
  await expect(editor.getByText("填写连接名称、地址和 Key")).toHaveCount(0);
  await editor.getByLabel("连接名称").fill("Anthropic");
  await editor.getByLabel("API Key", { exact: true }).fill("sk-ant-1");

  await picker.getByRole("checkbox", { name: "Claude Opus 5.5" }).click();
  await picker.getByRole("checkbox", { name: "claude-text-1" }).click();
  await editor.getByLabel("手动输入模型名称").fill("claude-custom");
  await editor.getByLabel("手动输入模型名称").press("Enter");
  expect(calls.discoveries.at(-1)).toEqual({ protocol: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-1" });

  // 能力按接口预填、可改；手填的模型用默认值。
  await expect(editor.getByLabel("claude-opus-5-5 上下文窗口")).toHaveValue("1000");
  await expect(editor.getByLabel("claude-opus-5-5 图片输入")).toBeChecked();
  await expect(editor.getByLabel("claude-text-1 图片输入")).not.toBeChecked();
  await editor.getByLabel("claude-text-1 上下文窗口").fill("1200");
  await expect(editor.getByRole("button", { name: "统一设置" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("anthropic-add-connection.png"), fullPage: true });

  await editor.getByRole("button", { name: "测试并保存 3 个模型" }).click();
  await expect(editor).toHaveCount(0);
  const opus = { model_name: "claude-opus-5-5", context_window_k: 1000, supports_image: true, effort_levels: ["low", "medium", "high", "xhigh", "max"] };
  const text = { model_name: "claude-text-1", context_window_k: 1200, supports_image: false, effort_levels: [] };
  const custom = { model_name: "claude-custom", context_window_k: 128, supports_image: false };
  expect(calls.tests.find((body) => body.model_name === opus.model_name)).toEqual({ protocol: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-1", ...opus });
  expect(calls.writes).toEqual([{ method: "POST", path: ROOT, body: { name: "Anthropic", protocol: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-1", models: [opus, text, custom] } }]);

  // 连接卡：协议标签与主机；模型行与 OpenAI 一样可编辑。
  const card = page.getByRole("region", { name: "连接 Anthropic" });
  await expect(card.getByText("api.anthropic.com")).toBeVisible();
  await expect(card.getByText("1M · 图片 · 强度 5 档")).toBeVisible();
  await expect(card.getByRole("button", { name: "编辑模型 claude-opus-5-5" })).toBeAttached();
  await page.screenshot({ path: testInfo.outputPath("anthropic-connection-card.png"), fullPage: true });
});

test("已有 Anthropic 连接：添加与编辑模型同 OpenAI；编辑连接时地址与 Key 都不能清空，换 Key 先测试", async ({ page }) => {
  const { calls } = mockModelBackend(page, [claude]);
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Anthropic" });

  await card.getByRole("button", { name: "添加模型" }).click();
  const editor = page.getByRole("region", { name: "给「Anthropic」添加模型" });
  // 协议跟随连接，不可再选；发现用这个连接的协议、地址与 Key。
  await expect(editor.getByRole("group", { name: "接口协议" })).toHaveCount(0);
  await expect(editor.getByLabel("手动输入模型名称")).toBeVisible();
  await expect(editor.getByRole("checkbox", { name: /Claude Opus 5.5/ })).toBeDisabled();
  expect(calls.discoveries.at(-1)).toEqual({ protocol: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-0" });
  await editor.getByRole("checkbox", { name: "Claude Haiku 5.5" }).click();
  await editor.getByRole("button", { name: "测试并保存 1 个模型" }).click();
  await expect(card.getByText("2 个模型")).toBeVisible();
  expect(calls.writes.at(-1)).toEqual({
    method: "POST",
    path: `${ROOT}/anthropic/models`,
    body: { models: [{ model_name: "claude-haiku-5-5", context_window_k: 200, supports_image: true, effort_levels: ["low", "medium", "high"] }] },
  });

  await card.getByRole("button", { name: "编辑模型 claude-haiku-5-5" }).click({ force: true });
  await card.getByLabel("claude-haiku-5-5 上下文窗口").fill("180");
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect.poll(() => calls.writes.at(-1)).toMatchObject({ method: "PUT", path: `${ROOT}/anthropic/models/claude-haiku-5-5`, body: { context_window_k: 180 } });

  await card.getByRole("button", { name: "编辑连接 Anthropic" }).click();
  await card.getByLabel("API Base URL").fill("");
  await expect(card.getByRole("button", { name: "测试并保存" })).toBeDisabled();
  await card.getByLabel("API Base URL").fill("https://api.anthropic.com");
  await card.getByLabel("API Key", { exact: true }).fill("");
  await expect(card.getByRole("button", { name: "测试并保存" })).toBeDisabled();
  await card.getByLabel("API Key", { exact: true }).fill("sk-ant-1");
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect.poll(() => calls.writes.at(-1)).toEqual({ method: "PUT", path: `${ROOT}/anthropic`, body: { api_key: "sk-ant-1" } });
  expect(calls.tests.at(-1)).toEqual({
    protocol: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-1",
    model_name: "claude-opus-5-5", context_window_k: 1000, supports_image: true, effort_levels: ["low", "medium", "high", "xhigh", "max"],
  });
});

test("Anthropic 发现失败写明原因并可重新获取；没有模型时提示手动输入；测试失败给出厂商原话", async ({ page }) => {
  const backend = mockModelBackend(page, [], {
    failing: new Set(["claude-opus-5-5"]),
    vendorMessage: "This model requires 30-day data retention to be enabled.",
    discoveryFailure: {
      error_code: "model_auth_failed",
      error_message: "鉴权失败，请检查 API Key 是否正确且有权访问该模型",
      vendor_message: "invalid x-api-key",
    },
  });
  await page.goto("/configuration/models");
  await page.getByRole("button", { name: "添加连接" }).click();
  const editor = page.getByRole("region", { name: "添加连接" });
  await editor.getByRole("group", { name: "接口协议" }).getByRole("button", { name: "Anthropic" }).click();
  await editor.getByLabel("API Key", { exact: true }).fill("sk-ant-1");

  const picker = editor.getByRole("group", { name: "可选模型" });
  await expect(picker.getByText("鉴权失败，请检查 API Key 是否正确且有权访问该模型")).toBeVisible();
  await expect(picker.getByText("invalid x-api-key")).toBeVisible();

  // 字段不用改也能重拉（如 Key 刚在控制台开通权限）。这次接口成功但没有模型：兼容地址常见，提示手动输入。
  backend.discovery.failure = null;
  backend.discovery.claudeModels = [];
  await picker.getByRole("button", { name: "重新获取" }).click();
  await expect(picker.getByText("接口没有返回模型，可在下方手动输入", { exact: true })).toBeVisible();

  backend.discovery.claudeModels = CLAUDE_MODELS;
  await picker.getByRole("button", { name: "重新获取" }).click();
  await picker.getByRole("checkbox", { name: "Claude Opus 5.5" }).click();
  await editor.getByLabel("连接名称").fill("Claude");
  await editor.getByRole("button", { name: "测试并保存 1 个模型" }).click();
  const row = editor.getByRole("list", { name: "已选模型" }).getByRole("listitem");
  await expect(row).toContainText("模型不存在");
  await expect(row).toContainText("This model requires 30-day data retention to be enabled.");
  expect(backend.calls.writes).toEqual([]);
});

test("切换协议会清空已选模型并换一份目录；预填的地址跟着换，改过的不动", async ({ page }) => {
  mockModelBackend(page, [], { discovered: ["qwen-a", "qwen-b"] });
  await page.goto("/configuration/models");
  await page.getByRole("button", { name: "添加连接" }).click();
  const editor = page.getByRole("region", { name: "添加连接" });
  const protocol = editor.getByRole("group", { name: "接口协议" });
  const baseUrl = editor.getByLabel("API Base URL");
  const picker = editor.getByRole("group", { name: "可选模型" });
  await expect(baseUrl).toHaveValue("");
  await editor.getByLabel("API Key", { exact: true }).fill("sk-packy");

  await protocol.getByRole("button", { name: "Anthropic" }).click();
  await expect(baseUrl).toHaveValue("https://api.anthropic.com");
  await picker.getByRole("checkbox", { name: "Claude Opus 5.5" }).click();
  await expect(editor.getByText("已选 1 个模型")).toBeVisible();

  await protocol.getByRole("button", { name: "OpenAI", exact: true }).click();
  await expect(baseUrl).toHaveValue("");
  await expect(editor.getByText("已选 1 个模型")).toHaveCount(0);
  await expect(editor.getByText("勾选左侧模型", { exact: true })).toBeVisible();

  await baseUrl.fill("https://packy.example/v1");
  await expect(picker.getByRole("checkbox", { name: "qwen-a" })).toHaveAttribute("aria-checked", "false");
  await protocol.getByRole("button", { name: "Anthropic" }).click();
  await expect(baseUrl).toHaveValue("https://packy.example/v1");
});

// 潜在缺陷：删除别的连接会顺带关掉正在编辑的连接，未保存的修改不提示就丢了。
test("删除连接只关掉作用在它上面的编辑器，别的连接上没保存的修改还在", async ({ page }) => {
  const other: Connection = { ...demo, connection_id: "packy", name: "Packy", models: [{ ...demo.models[0]!, config_id: "packy/qwen-a", connection_id: "packy", model_name: "qwen-a" }] };
  mockModelBackend(page, [demo, other]);

  await page.goto("/configuration/models");
  const demoCard = page.getByRole("region", { name: "连接 Demo" });
  await demoCard.getByRole("button", { name: "编辑连接 Demo" }).click();
  const nameField = demoCard.getByRole("textbox", { name: "连接名称" });
  await nameField.fill("Demo 改名中");

  await page.getByRole("region", { name: "连接 Packy" }).getByRole("button", { name: "删除连接 Packy" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.getByRole("region", { name: "连接 Packy" })).toHaveCount(0);
  await expect(nameField).toHaveValue("Demo 改名中");
});

/** 删除另一个连接：失效并重新读取模型列表（编辑器保持打开），用来让外部改动进入页面。 */
async function deleteConnection(page: Page, name: string) {
  await page.getByRole("region", { name: `连接 ${name}` }).getByRole("button", { name: `删除连接 ${name}` }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.getByRole("region", { name: `连接 ${name}` })).toHaveCount(0);
}

const spare: Connection = { connection_id: "spare", name: "Spare", protocol: "openai", base_url: "https://spare.example/v1", api_key: "spare-key", models: [] };

test("编辑连接期间配置文件在外部换了 Key：没碰过的字段跟着刷新，保存只提交改过的名称", async ({ page }) => {
  const { calls, connections } = mockModelBackend(page, [demo, spare]);
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });
  await card.getByRole("button", { name: "编辑连接 Demo" }).click();
  connections[0]!.api_key = "rotated-key";
  connections[0]!.base_url = "https://new.example/v1";
  await deleteConnection(page, "Spare");

  // 没碰过的编辑器不算有修改：显示最新值，按钮仍是不可用的「保存」，取消不需要确认。
  await expect(card.getByRole("textbox", { name: "API Base URL" })).toHaveValue("https://new.example/v1");
  await expect(card.getByRole("button", { name: "保存", exact: true })).toBeDisabled();
  await card.getByRole("textbox", { name: "连接名称" }).fill("Renamed");
  await card.getByRole("button", { name: "保存", exact: true }).click();
  await expect.poll(() => calls.writes.filter((write) => write.method === "PUT")).toEqual([{ method: "PUT", path: `${ROOT}/demo`, body: { name: "Renamed" } }]);
  expect(calls.tests).toHaveLength(0);
});

test("没碰过的连接编辑器在列表刷新后取消不弹确认", async ({ page }) => {
  const { connections } = mockModelBackend(page, [demo, spare]);
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });
  await card.getByRole("button", { name: "编辑连接 Demo" }).click();
  connections[0]!.api_key = "rotated-key";
  await deleteConnection(page, "Spare");
  await card.getByRole("button", { name: "取消" }).click();
  await expect(page.getByText("放弃未保存的修改？")).toHaveCount(0);
  await expect(card.getByRole("button", { name: "编辑连接 Demo" })).toBeVisible();
});

test("编辑模型能力期间外部改了上下文窗口：只提交勾选的能力，不把窗口改回去", async ({ page }) => {
  const { calls, connections } = mockModelBackend(page, [demo, spare]);
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });
  await card.getByRole("button", { name: "编辑模型 demo-model" }).click({ force: true });
  connections[0]!.models[0]!.context_window_k = 256;
  await deleteConnection(page, "Spare");

  await expect(card.getByRole("spinbutton", { name: "demo-model 上下文窗口（K）" })).toHaveValue("256");
  await card.getByRole("checkbox", { name: "demo-model 图片输入" }).check();
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect.poll(() => calls.writes.filter((write) => write.method === "PUT")).toEqual([
    { method: "PUT", path: `${ROOT}/demo/models/demo-model`, body: { supports_image: true } },
  ]);
  expect(calls.tests.at(-1)).toMatchObject({ context_window_k: 256, supports_image: true });
});

test("切到别的应用再切回（失焦再聚焦、可见性不变）就重读模型配置，刚读过也照读", async ({ page }) => {
  const { connections } = mockModelBackend(page, [demo]);
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });
  await expect(card.getByText("api.example.com")).toBeVisible();
  connections[0]!.base_url = "https://edited.example/v1";

  // 无头浏览器没有真实的应用切换：模拟窗口失去焦点再回来，页面可见性全程不变。
  await page.evaluate(() => {
    const realHasFocus = document.hasFocus.bind(document);
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
    document.hasFocus = realHasFocus;
    window.dispatchEvent(new Event("focus"));
  });
  await expect(card.getByText("edited.example")).toBeVisible();
});

test("测试并保存途中离开页面并确认放弃：探活中止，修改不写入", async ({ page }) => {
  const { calls } = mockModelBackend(page, [demo], { testDelayMs: 1500 });
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });
  await card.getByRole("button", { name: "编辑连接 Demo" }).click();
  await card.getByLabel("API Key", { exact: true }).fill("typed-key");
  await card.getByRole("button", { name: "测试并保存" }).click();
  await expect.poll(() => calls.tests.length).toBe(1);

  await page.getByText("MCP 服务", { exact: true }).first().click();
  await page.getByRole("button", { name: "放弃修改" }).click();
  await expect(page).toHaveURL(/\/configuration\/mcp$/);
  await page.waitForTimeout(2500);
  expect(calls.writes).toEqual([]);
});

test("输入框的模型选择器按连接分组", async ({ page }) => {
  mockModelBackend(page, [demo, { ...demo, connection_id: "packy", name: "Packy", models: [{ ...demo.models[0]!, config_id: "packy/qwen-a", connection_id: "packy", model_name: "qwen-a" }] }]);

  await page.goto("/");
  await page.getByRole("button", { name: "选择工作区" }).click();
  await page.getByRole("option", { name: /demo/ }).click();
  await page.getByRole("combobox", { name: "选择模型" }).click();
  const list = page.getByRole("listbox");
  await expect(list.getByRole("group", { name: "Demo" }).getByRole("option", { name: "demo-model" })).toBeVisible();
  await expect(list.getByRole("group", { name: "Packy" }).getByRole("option", { name: "qwen-a" })).toBeVisible();
});

// 潜在缺陷：删除确认取消后焦点回到「删除模型」，这一行的按钮一直显示。
test("模型行：取消删除后移开鼠标，编辑与删除按钮隐藏", async ({ page }) => {
  mockModelBackend(page, [demo], { discovered: ["demo-model", "other-model"] });
  await page.goto("/configuration/models");
  const card = page.getByRole("region", { name: "连接 Demo" });
  const actions = card.getByRole("button", { name: "编辑模型 demo-model" }).locator("xpath=..");
  await card.getByRole("button", { name: "删除模型 demo-model" }).click({ force: true });
  await page.getByRole("button", { name: "取消" }).click();
  await page.mouse.move(0, 0);
  await expect.poll(() => actions.evaluate((e) => getComputedStyle(e).opacity)).toBe("0");
});
