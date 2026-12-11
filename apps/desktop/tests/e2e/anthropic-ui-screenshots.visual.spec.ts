import fs from "node:fs";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import type { ObservedMessage, ObservedRun } from "../../lib/api/session-observation";
import type { TransportMessagePart } from "../../lib/assistant/contract";
import type { TokenUsage } from "../../lib/model/token-usage";
import { activity, assistantMessage, outcome, toolCallPart, transportState, userMessage } from "../unit/transport-fixtures";
import { API_ORIGIN, OUTPUT_DIR } from "./e2e-env";
import { contractViolations, mockModelBackend, resetContractViolations, type Connection, type Discovered } from "./model-config-backend";
import { seedState } from "./transport-fixtures";
import { asideCard } from "./conversation-aside-fixtures";

/**
 * 接入 Anthropic 后各界面的截图册：模型配置（两种协议）、输入框的推理强度、子 Agent 表单、用量、观测页、
 * 工具间旁白与模型错误的呈现。**不是基线比对**（没有 `toHaveScreenshot`、不入库基线），只产出图片供人逐张看，
 * 改了这些界面后重跑一遍再看。
 *
 * 文件名带 `.visual`：日常 `npm run test:e2e` 不跑它；用视觉配置单独跑（无头，不弹窗）：
 *
 *   COSIR_E2E_SLOT=2 npx playwright test -c playwright.visual.config.ts anthropic-ui-screenshots
 *
 * 图片在 `test-results/slot-<N>-visual/anthropic-ui/<编号>-<名称>-<light|dark>-<wide|narrow>.png`（Playwright 每次
 * 运行开始时清空输出目录，图片随之重出）。状态全部由内存测试服务与路由模拟拼出，不需要真实后端。
 */
const SHOTS = path.resolve(__dirname, "../..", `${OUTPUT_DIR}-visual`, "anthropic-ui");
const SESSION_ID = 42;

const THEMES = ["light", "dark"] as const;
const SIZES = { wide: { width: 1440, height: 900 }, narrow: { width: 900, height: 700 } } as const;
type Variant = { theme: (typeof THEMES)[number]; size: keyof typeof SIZES };
const ALL_VARIANTS: Variant[] = THEMES.flatMap((theme) => (Object.keys(SIZES) as (keyof typeof SIZES)[]).map((size) => ({ theme, size })));
const WIDE_VARIANTS = ALL_VARIANTS.filter((variant) => variant.size === "wide");

/** 清掉内存测试服务里别的用例留下的会话，再定外观与视口；`storage` 是要预置的其他本地偏好（如某个会话选中的模型）。 */
async function setup(page: Page, { theme, size }: Variant, storage: Record<string, unknown> = {}) {
  await page.request.post(`${API_ORIGIN}/__test__/reset`);
  await page.setViewportSize(SIZES[size]);
  await page.addInitScript(([preference, extra]) => {
    localStorage.clear();
    localStorage.setItem("cosir:theme", JSON.stringify({ state: { preference }, version: 0 }));
    for (const [key, value] of Object.entries(extra)) localStorage.setItem(key, JSON.stringify(value));
  }, [theme, storage] as const);
}

type Clip = { x: number; y: number; width: number; height: number };

/** `clip` 只截一块：同一界面只有局部不同的一组图（各档位的选择器、各种错误）用它，免得每张都是整屏。 */
async function shot(page: Page, name: string, { theme, size }: Variant, clip?: Clip) {
  await expect(page.locator("html")).toHaveClass(theme === "dark" ? /dark/ : /^(?!.*dark)/);
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}-${theme}-${size}.png`), animations: "disabled", clip });
}

/**
 * 配置页的内容在页内滚动容器里，窄视口一屏装不下：先截顶部，装不下时再截一张滚到底的（文件名带 `-end`）。
 * 截之前让焦点离开输入框、鼠标移开，免得焦点环与悬停态混进图里。
 */
async function shotScrolled(page: Page, name: string, variant: Variant, anchor: ReturnType<Page["locator"]>) {
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.mouse.move(0, 0);
  const overflow = await anchor.evaluate((element) => {
    let scroller: HTMLElement | null = element.parentElement;
    while (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) scroller = scroller.parentElement;
    if (!scroller) return 0;
    scroller.scrollTop = 0;
    return scroller.scrollHeight - scroller.clientHeight;
  });
  await shot(page, name, variant);
  if (overflow < 40) return;
  await anchor.evaluate((element) => {
    let scroller: HTMLElement | null = element.parentElement;
    while (scroller && scroller.scrollHeight <= scroller.clientHeight + 1) scroller = scroller.parentElement;
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });
  await shot(page, `${name}-end`, variant);
}

/* ---------- 模型配置页 ---------- */

const OPENAI_MODELS = ["deepseek-chat", "deepseek-reasoner", "qwen-max-latest", "qwen-vl-plus", "openai-compatible/deepseek-prover-v2-671b-instruct-2026-11"];
const FIVE_LEVELS = ["low", "medium", "high", "xhigh", "max"];
const CLAUDE_CATALOG: Discovered[] = [
  { model_name: "claude-opus-5-5", display_name: "Claude Opus 5.5", context_window_k: 1000, supports_image: true, effort_levels: FIVE_LEVELS },
  { model_name: "claude-sonnet-5-5", display_name: "Claude Sonnet 5.5", context_window_k: 1000, supports_image: true, effort_levels: FIVE_LEVELS },
  { model_name: "claude-fable-5-2", display_name: "Claude Fable 5.2", context_window_k: 1000, supports_image: true, effort_levels: FIVE_LEVELS },
  { model_name: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", context_window_k: 200, supports_image: true, effort_levels: ["low", "medium", "high"] },
];
const AUTH_FAILURE = {
  error_code: "model_auth_failed",
  error_message: "鉴权失败，请检查 API Key 是否正确且有权访问该模型",
  vendor_message: "Could not resolve authentication method. Expected either api_key or auth_token to be set. Or for one of the \"X-Api-Key\" or \"Authorization\" headers to be explicitly omitted",
};
const model = (connectionId: string, modelName: string, contextWindowK: number, supportsImage: boolean, effortLevels: string[]) =>
  ({ config_id: `${connectionId}/${modelName}`, connection_id: connectionId, model_name: modelName, context_window_k: contextWindowK, supports_image: supportsImage, effort_levels: effortLevels });
const PACKY: Connection = {
  connection_id: "packy", name: "Packy 中转", protocol: "openai", base_url: "https://www.packyapi.com/v1", api_key: "sk-packy",
  models: [
    model("packy", "deepseek-chat", 128, false, ["low", "high", "max"]),
    model("packy", "qwen-vl-plus", 256, true, ["low", "high", "max"]),
    model("packy", "openai-compatible/deepseek-prover-v2-671b-instruct-2026-11", 64, false, ["low", "high", "max"]),
  ],
};
const ANTHROPIC: Connection = {
  connection_id: "anthropic", name: "Anthropic", protocol: "anthropic", base_url: "https://api.anthropic.com", api_key: "sk-ant-0",
  models: [
    model("anthropic", "claude-opus-5-5", 1000, true, FIVE_LEVELS),
    model("anthropic", "claude-sonnet-5-5", 1000, true, FIVE_LEVELS),
    model("anthropic", "claude-haiku-5-5", 200, true, ["low", "medium", "high"]),
  ],
};

async function openAddConnection(page: Page) {
  await page.goto("/configuration/models");
  await page.getByRole("button", { name: "添加连接" }).click();
  return page.getByRole("region", { name: "添加连接" });
}

/* ---------- 对话页 ---------- */

async function seedSession(page: Page, title: string) {
  await page.request.post(`${API_ORIGIN}/__test__/reset`);
  await page.request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title } });
}

/** 输入框选择器用的模型目录：2、3、4、5 档与没有档位的模型各一个。 */
const EFFORT_MODELS = [
  { name: "two-levels", levels: ["low", "high"] },
  { name: "three-levels", levels: ["low", "high", "max"] },
  { name: "four-levels", levels: ["low", "medium", "high", "max"] },
  { name: "five-levels", levels: FIVE_LEVELS },
  { name: "no-effort", levels: [] },
] as const;
const EFFORT_CATALOG = {
  path: "/models.json",
  connections: [{
    connection_id: "demo", name: "Demo", protocol: "openai", base_url: "https://api.example.com/v1", api_key: "k",
    models: EFFORT_MODELS.map(({ name, levels }) => model("demo", name, 128, false, [...levels])),
  }],
};

const text = (value: string, finalReply = false): TransportMessagePart => ({ type: "text", text: value, finalReply });
const USAGE: TokenUsage = { input_tokens: 48_200, output_tokens: 1_860, total_tokens: 50_060, cache_hit_tokens: 41_300, cache_write_tokens: 5_400, cache_miss_tokens: 6_900, reasoning_tokens: 720 };

/** 工具间旁白：旁白 → 调用 → 旁白 → 调用 → 最终回复；`running` 时最后一步工具还在跑、还没有最终回复。 */
function narrationParts(running: boolean): TransportMessagePart[] {
  return [
    text("先看调度循环写在哪里，再决定配置项放哪。"),
    toolCallPart("search", "search_content", {
      status: "completed", args: { pattern: "setInterval|tick", path: "src/" },
      displayData: { kind: "content-search-results", pattern: "tick", path: "src", match_count: 2, matches: [
        { path: "src/session.ts", line: 22, content: "const TICK_MS = 250", is_match: true },
        { path: "src/config.ts", line: 31, content: "tick", is_match: true },
      ] },
    }),
    text("tick 是写死的常量，配置模块已有读取工具，直接加一个 `scheduler.tickMs` 字段，然后跑一遍测试确认。"),
    toolCallPart("test", "execute_terminal", {
      status: running ? "running" : "completed", args: { intent: "运行单元测试", command: "bun test tests/session.test.ts" },
      displayData: { kind: "terminal-result", command: "bun test tests/session.test.ts", workdir: "/work", output: "bun test v1.1\n\ntests/session.test.ts:\n✓ tick reads config\n✓ tick falls back to 250\n", ...(running ? {} : { exit_code: 0 }) },
    }),
    ...(running ? [] : [text("已把调度间隔改为读配置项 `scheduler.tickMs`，默认值仍是 250；两个单测都通过。", true)]),
  ];
}

/** Run 失败时后端给的 `error`：有厂商原话时 `message` 是原话，否则是受控文案（`run_failure.py` 的文案表）。 */
const MODEL_ERRORS: { code: string; message: string }[] = [
  { code: "model_content_blocked", message: "I can't help with writing code that is designed to exfiltrate credentials from other users' machines. If you're doing authorized security testing, I can help you design the test plan instead." },
  { code: "model_context_window_exceeded", message: "上下文过长，请新建会话或精简内容后重试" },
  { code: "model_auth_failed", message: "模型服务鉴权失败，请检查 API Key 配置" },
  { code: "model_rate_limited", message: "模型服务请求过于频繁，请稍后重试" },
  { code: "model_insufficient_quota", message: "模型服务配额或余额不足，请充值或更换模型" },
  { code: "model_not_found", message: "所选模型当前不可用，请在模型设置中重新选择" },
  { code: "model_timeout", message: "模型服务响应超时，请稍后重试" },
  { code: "model_network_error", message: "无法连接模型服务，请检查网络或代理设置" },
  { code: "model_service_error", message: "模型服务暂时不可用，请稍后重试" },
  { code: "model_invalid_response", message: "模型服务返回了无法识别的响应，请检查接口地址后重试" },
];

/* ---------- 观测页 ---------- */

const observed = (sequence: number, patch: Partial<ObservedMessage>): ObservedMessage => ({
  id: sequence, session_id: SESSION_ID, turn: 1, inherited: false, sequence, include_in_context: true, project_to_transport: true,
  withdrawn: false, created_at: `2026-11-30T01:02:0${sequence}.000Z`, updated_at: `2026-11-30T01:02:0${sequence}.500Z`, role: "user", kind: "user_input", content: "", ...patch,
});
const OBSERVED_RUN: ObservedRun = {
  status: "completed", opened_by: "user", end_reason: "end", error_code: null,
  started_at: "2026-11-30T01:02:00.000Z", updated_at: "2026-11-30T01:02:09.000Z",
  changes: [
    { at: "2026-11-30T01:02:00.000Z", status: "running", previous_status: null, previous_at: null, end_reason: null, latest: false },
    { at: "2026-11-30T01:02:09.000Z", status: "completed", previous_status: "running", previous_at: "2026-11-30T01:02:00.000Z", end_reason: "end", latest: true },
  ],
};
const OBSERVED_MESSAGES: ObservedMessage[] = [
  observed(0, { role: "system", kind: null, turn: 0, content: "你是本地编程助手。" }),
  observed(1, { content: "把调度 tick 改成可配置，并补测试" }),
  observed(2, {
    role: "assistant", kind: null, content: "先看调度循环写在哪里。", reasoning_content: "需要先确认 tick 的定义位置。",
    tool_calls: [{ id: "call-1", name: "search_content", args: { pattern: "tick" } }],
    usage: { input_tokens: 21_400, output_tokens: 640, total_tokens: 22_040, cache_hit_tokens: 14_800, cache_write_tokens: 5_400, cache_miss_tokens: 6_600, reasoning_tokens: 310 },
  }),
  observed(3, { role: "tool", kind: null, tool_call_id: "call-1", tool_name: "search_content", status: "completed", content: "src/session.ts:22: const TICK_MS = 250" }),
  observed(4, {
    role: "assistant", kind: null, content: "已把调度间隔改为读配置项。",
    usage: { input_tokens: 26_800, output_tokens: 1_220, total_tokens: 28_020, cache_hit_tokens: 26_500, cache_write_tokens: 0, cache_miss_tokens: 300, reasoning_tokens: 410 },
  }),
];

// 模型配置的模拟后端会记下不合契约的请求；截图册不做行为断言，但请求错了图也不可信。
test.beforeEach(() => resetContractViolations());
test.afterEach(() => { expect(contractViolations()).toEqual([]); });

for (const variant of ALL_VARIANTS) {
  test.describe(`${variant.theme} ${variant.size}`, () => {
    test("01 添加连接 · OpenAI：已选两个模型，可编辑上下文与图片输入", async ({ page }) => {
      await setup(page, variant);
      mockModelBackend(page, [], { discovered: OPENAI_MODELS });
      const editor = await openAddConnection(page);
      await editor.getByLabel("连接名称").fill("Packy 中转");
      await editor.getByLabel("API Base URL").fill("https://www.packyapi.com/v1");
      await editor.getByLabel("API Key", { exact: true }).fill("sk-packy-0000000000");
      const picker = editor.getByRole("group", { name: "可选模型" });
      await picker.getByRole("checkbox", { name: "qwen-vl-plus" }).click();
      await picker.getByRole("checkbox", { name: /deepseek-prover/ }).click();
      await editor.getByLabel("qwen-vl-plus 图片输入").check();
      await editor.getByLabel("qwen-vl-plus 上下文窗口（K）").fill("256");
      await shotScrolled(page, "01-add-openai", variant, editor);
    });

    test("02 添加连接 · Anthropic：预填官方地址、填了 Key，已选两个模型按接口预填能力", async ({ page }) => {
      await setup(page, variant);
      mockModelBackend(page, [], { claudeModels: CLAUDE_CATALOG });
      const editor = await openAddConnection(page);
      await editor.getByRole("group", { name: "接口协议" }).getByRole("button", { name: "Anthropic" }).click();
      await editor.getByLabel("API Key", { exact: true }).fill("sk-ant-0000000000");
      const picker = editor.getByRole("group", { name: "可选模型" });
      await picker.getByRole("checkbox", { name: "Claude Opus 5.5" }).click();
      await picker.getByRole("checkbox", { name: "Claude Haiku 5.5" }).click();
      await expect(editor.getByLabel("claude-opus-5-5 上下文窗口")).toHaveValue("1000");
      await shotScrolled(page, "02-add-anthropic", variant, editor);
    });

    test("03 添加连接 · 发现失败：受控原因、厂商原话与「重新获取」", async ({ page }) => {
      await setup(page, variant);
      mockModelBackend(page, [], { discoveryFailure: AUTH_FAILURE });
      const editor = await openAddConnection(page);
      await editor.getByRole("group", { name: "接口协议" }).getByRole("button", { name: "Anthropic" }).click();
      await editor.getByLabel("API Key", { exact: true }).fill("sk-ant-0000000000");
      await expect(editor.getByRole("button", { name: "重新获取" })).toBeVisible();
      await shotScrolled(page, "03-discovery-failed", variant, editor);
    });

    test("04 添加连接 · 测试失败：草稿行上的受控文案与厂商原话", async ({ page }) => {
      await setup(page, variant);
      mockModelBackend(page, [], {
        claudeModels: CLAUDE_CATALOG,
        failing: new Set(["claude-opus-5-5"]),
        vendorMessage: "This model requires 30-day data retention to be enabled for your organization. Visit the console's privacy settings to turn it on, then try again.",
      });
      const editor = await openAddConnection(page);
      await editor.getByRole("group", { name: "接口协议" }).getByRole("button", { name: "Anthropic" }).click();
      await editor.getByLabel("连接名称").fill("Anthropic");
      await editor.getByLabel("API Key", { exact: true }).fill("sk-ant-0000000000");
      const picker = editor.getByRole("group", { name: "可选模型" });
      await picker.getByRole("checkbox", { name: "Claude Opus 5.5" }).click();
      await picker.getByRole("checkbox", { name: "Claude Sonnet 5.5" }).click();
      await editor.getByRole("button", { name: "测试并保存 2 个模型" }).click();
      await expect(editor.getByText("模型不存在")).toBeVisible();
      // 等保存成功的提示条消失，免得盖住右下角。
      await expect(page.locator("[data-sonner-toast]")).toHaveCount(0, { timeout: 10_000 });
      await shotScrolled(page, "04-test-failed", variant, editor);
    });

    test("05 连接卡：OpenAI 与 Anthropic 连接并排", async ({ page }) => {
      await setup(page, variant);
      mockModelBackend(page, [PACKY, ANTHROPIC]);
      await page.goto("/configuration/models");
      await expect(page.getByRole("region", { name: "连接 Anthropic" }).getByText("api.anthropic.com")).toBeVisible();
      // 悬停一行，把行尾操作也截进来：两种协议的模型行同样可编辑、可删除。
      await page.getByRole("region", { name: "连接 Anthropic" }).getByText("claude-sonnet-5-5").hover();
      await shot(page, "05-connection-cards", variant);
    });

    for (const { name, levels } of EFFORT_MODELS) {
      test(`06 输入框的模型与推理强度：${name}（${levels.length} 档）`, async ({ page }) => {
        await setup(page, variant, { "cosir:model-selection": { state: { sessions: { [SESSION_ID]: { modelConfigId: `demo/${name}`, reasoningEffort: null } }, workspaces: {} }, version: 0 } });
        await seedSession(page, "推理强度");
        await seedState(page.request, SESSION_ID, transportState({
          messages: [userMessage("u-1", 1, "你好"), assistantMessage("assistant-turn-1", 1, [text("你好，有什么要做的？", true)], outcome("completed"))],
          activity: activity(1, "completed", { endReason: "end" }),
        }));
        await page.route("**/configuration/model-connections", (route) => route.fulfill({ json: EFFORT_CATALOG }));
        await page.goto(`/sessions/${SESSION_ID}`);
        const trigger = page.getByRole("combobox", { name: "选择模型" });
        await expect(trigger).toContainText(name);
        await trigger.click();
        await expect(page.getByRole("option", { name })).toBeVisible();
        await expect(page.getByRole("radiogroup", { name: "推理强度" }).getByRole("radio")).toHaveCount(levels.length);
        // 只截输入框这一栏从弹层顶到视口底的一块：五张图只有弹层与触发器不同。
        const popover = (await page.locator('[data-slot="model-selector-content"]').boundingBox())!;
        const composer = (await page.locator("form").filter({ has: page.getByLabel("消息输入") }).boundingBox())!;
        const viewport = page.viewportSize()!;
        const left = Math.max(0, composer.x - 16);
        await shot(page, `06-composer-effort-${name}`, variant, { x: left, y: popover.y - 16, width: Math.min(viewport.width - left, composer.width + 32), height: viewport.height - popover.y + 16 });
      });
    }

    test("07 子 Agent 配置表单：推理强度五档与两句旁注", async ({ page }) => {
      await setup(page, variant);
      const reviewer = {
        agent_id: "reviewer", role: "child", description: "审查代码质量", system_prompt: "只读审查，输出问题清单。", allowed_tool_groups: ["文件"], max_steps: 100,
        model_config_id: null, model_settings: { reasoning_effort: "xhigh" }, source: "user_file", path: ".cosir/agents/reviewer.json", revision: "r0", deletable: true,
        validation_status: "valid", validation_error: null, file_name: "reviewer.json",
      };
      await page.route((url) => url.origin === API_ORIGIN && /^\/configuration\/agents(\/[^/]+)?$/.test(url.pathname), (route) => route.fulfill({ json: route.request().method() === "GET" ? [reviewer] : reviewer }));
      await page.goto("/configuration/agents");
      await page.getByRole("button", { name: "编辑 reviewer" }).click();
      const effort = page.getByRole("combobox", { name: /推理强度/ });
      await expect(effort.getByRole("option")).toHaveText(["跟随默认", "低", "中", "高", "超高", "最高"]);
      await expect(page.getByText("所选模型没有这一档时取最接近的。", { exact: true })).toBeVisible();
      await effort.scrollIntoViewIfNeeded();
      await shot(page, "07-agent-form", variant);
      // 原生下拉的弹出层由系统绘制，无头截图里没有；把它临时摊成列表框，只为把六个选项一次截进图里。
      // 摊开后它的角色从 combobox 变成 listbox，所以先拿住元素再改。
      const select = await effort.elementHandle();
      await select!.evaluate((element) => { (element as HTMLSelectElement).size = (element as HTMLSelectElement).options.length; (element as HTMLElement).style.height = "auto"; });
      await select!.scrollIntoViewIfNeeded();
      await shot(page, "07-agent-form-options", variant);
    });

    test("08 侧栏「上下文」卡展开：占用与最近一步", async ({ page }) => {
      await setup(page, variant);
      await seedSession(page, "用量");
      await seedState(page.request, SESSION_ID, transportState({
        messages: [userMessage("u-1", 1, "把调度 tick 改成可配置"), assistantMessage("assistant-turn-1", 1, [text("已把调度间隔改为读配置项 `scheduler.tickMs`。", true)], outcome("completed", { durationMs: 9_000 }))],
        activity: activity(1, "completed", { endReason: "end" }),
        contextUsage: { usage: USAGE, windowTotal: 1_000_000 },
      }));
      await page.goto(`/sessions/${SESSION_ID}`);
      const card = await asideCard(page, "上下文");
      await card.getByRole("button", { name: "上下文", exact: true }).click();
      await expect(card.getByRole("progressbar", { name: "上下文占用" })).toBeVisible();
      await shot(page, "08-context-card", variant);
    });

    test("09 观测页用量页签：缓存命中、缓存写入、推理都有值", async ({ page }) => {
      await setup(page, variant);
      await page.route(`**/sessions/${SESSION_ID}/observation*`, (route) => route.fulfill({ json: { session_title: "调度 tick 可配置", last_turn: 1, messages: OBSERVED_MESSAGES, runs: [OBSERVED_RUN] } }));
      await page.goto(`/session-observer?session_id=${SESSION_ID}&turn=1`);
      await page.getByTestId("observer-row-2").click();
      const detail = page.getByRole("region", { name: "消息详情" });
      await detail.getByRole("button", { name: "用量", exact: true }).click();
      await expect(detail.getByText("缓存写入 tokens")).toBeVisible();
      await page.mouse.move(0, 0);
      await shot(page, "09-observer-usage", variant);
    });

    for (const running of [false, true]) {
      test(`10 工具间旁白：${running ? "运行中，最后一步工具还在跑" : "已完成，过程展开"}`, async ({ page }) => {
        await setup(page, variant);
        await seedSession(page, "工具间旁白");
        const state = transportState({
          messages: [userMessage("u-1", 1, "把调度 tick 改成可配置，并补测试"), assistantMessage("assistant-turn-1", 1, narrationParts(running), running ? null : outcome("completed", { durationMs: 96_000 }))],
          // 运行中的用时按开始时刻现算：给一个刚过去不久的时刻，免得图上是几百小时。
          activity: activity(1, running ? "running" : "completed", { endReason: running ? null : "end", launch: { modelConfigId: "demo/demo-model", reasoningEffort: null }, startedAt: new Date(Date.now() - 42_000).toISOString() }),
        });
        // `hold`：运行中的种子不让模拟后端接着往下演。
        await page.request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: SESSION_ID, state, hold: running } });
        await page.goto(`/sessions/${SESSION_ID}`);
        const assistant = page.locator('[data-role="assistant"]').last();
        const head = assistant.locator('[data-slot="process-head"]');
        if (!running) await head.click();
        await expect(head).toHaveAttribute("aria-expanded", "true");
        await expect(assistant.getByText("先看调度循环写在哪里，再决定配置项放哪。", { exact: true })).toBeVisible();
        await page.mouse.move(0, 0);
        await shot(page, `10-narration-${running ? "running" : "settled"}`, variant);
      });
    }
  });
}

for (const variant of WIDE_VARIANTS) {
  test.describe(`${variant.theme} ${variant.size}`, () => {
    for (const error of MODEL_ERRORS) {
      test(`11 模型错误的呈现：${error.code}`, async ({ page }) => {
        await setup(page, variant);
        await seedSession(page, "模型错误");
        await seedState(page.request, SESSION_ID, transportState({
          messages: [userMessage("u-1", 1, "把调度 tick 改成可配置，并补测试"), assistantMessage("assistant-turn-1", 1, [], outcome("failed", { endReason: error.code, error, durationMs: 4_000 }))],
          activity: activity(1, "failed", { endReason: error.code, error }),
        }));
        await page.goto(`/sessions/${SESSION_ID}`);
        const assistant = page.locator('[data-role="assistant"]').last();
        await expect(assistant).toContainText(error.message);
        await page.mouse.move(0, 0);
        // 十种错误只有这一条回复不同：截用户消息到回复脚注这一块。
        const user = (await page.locator('[data-role="user"]').last().boundingBox())!;
        const reply = (await assistant.boundingBox())!;
        await shot(page, `11-error-${error.code.replace(/^model_/, "").replaceAll("_", "-")}`, variant, { x: reply.x - 24, y: user.y - 16, width: reply.width + 48, height: reply.y + reply.height - user.y + 40 });
      });
    }
  });
}

