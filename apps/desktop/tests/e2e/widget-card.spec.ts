import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { TransportWidget } from "@/lib/assistant/contract";
import type { FixturePart } from "../support/compose-reply.mjs";
import { toolCallPart } from "../unit/transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

/** 对话里的卡片：内容画在隔离框里，点击填输入框、状态滚走再回来还在、出错有出路。试渲染在 `desktop-e2e/widget-check.spec.ts`。 */

const SESSION_ID = 8301;
const SHOT = "a".repeat(64);
const widgetCall = (id: string, widget: Partial<TransportWidget> & { code: string }, toolName = "show_widget"): FixturePart =>
  toolCallPart(id, toolName, { status: "completed", args: { title: "耗时" }, widget: { title: "耗时", height: 120, screenshot: SHOT, ...widget } });
const text = (value: string, body = false): FixturePart => ({ type: "text", text: value, status: "completed", body });

const COUNTER = `<button id="b">点了 0 次</button><button id="ask">追问</button><script>
  let n = genframe.state?.n ?? 0; const draw = () => { b.textContent = "点了 " + n + " 次"; }; draw();
  b.onclick = () => { n += 1; genframe.setState({ n }); draw(); };
  ask.onclick = () => sendPrompt("为什么测试这么久？");
</script>`;

async function open(page: Page, request: APIRequestContext, parts: FixturePart[]) {
  await page.route(`${API_ORIGIN}/attachments/**`, (route) => route.fulfill({ contentType: "image/svg+xml", body: `<svg xmlns="http://www.w3.org/2000/svg" width="720" height="120"><rect width="720" height="120" fill="teal"/></svg>` }));
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "卡片" } });
  await seedState(request, SESSION_ID, completedState(1, { id: "u-1", parts: [text("分析一下")] }, parts));
  await page.goto(`/sessions/${SESSION_ID}`);
}
test.beforeEach(async ({ request }) => { await request.post(`${API_ORIGIN}/__test__/reset`); });
const frame = (page: Page) => page.locator('[data-slot="widget-card"] [data-slot="widget-frame"] iframe').contentFrame();
const composer = (page: Page) => page.getByRole("textbox", { name: "消息输入" });

// 目的：读到的是一篇连贯的正文；潜在缺陷：说明被收进过程，或卡片与话的先后被打乱。
test("卡片与前后的话按输出顺序排，修改只留最新一版，下一步建议在最后", async ({ page, request }) => {
  await open(page, request, [
    text("我先查代码"), toolCallPart("r", "read_file", { status: "completed" }),
    text("原理如下", true), widgetCall("w1", { code: "<p>第一版</p>" }), text("文字被裁了，修一下"), widgetCall("w2", { code: "<p>第二版</p>" }, "edit_widget"),
    text("图里可以看到", true),
    toolCallPart("n", "offer_next_step", { status: "completed", displayData: { kind: "next-step", ask: "继续吗？", replies: ["继续"], recap: "画完了。" } }),
    text("总结", true),
  ]);
  await expect(frame(page).getByText("第二版")).toBeVisible();
  await expect(page.locator('[data-slot="widget-card"]')).toHaveCount(1);
  const visible = await page.locator('[data-slot="turn"] > [data-part-index]:not([hidden])').evaluateAll((items) => items.map((item) => item.getAttribute("data-slot") === "widget-part" ? "卡片" : item.textContent?.trim()));
  expect(visible).toEqual(["原理如下", "卡片", "图里可以看到", "总结"]);
  const card = await page.locator('[data-slot="next-step-card"]').boundingBox(), last = await page.getByText("总结").boundingBox();
  expect(card!.y).toBeGreaterThan(last!.y);
  await page.screenshot({ path: test.info().outputPath("order.png") });
});

test("点卡片里的按钮把话填进输入框，不直接发出", async ({ page, request }) => {
  await open(page, request, [widgetCall("w", { code: COUNTER }), text("看图", true)]);
  await frame(page).getByRole("button", { name: "追问" }).click();
  await expect(composer(page)).toContainText("为什么测试这么久？");
  await expect(page.locator('[data-slot="user-message"], [data-role="user"]').filter({ hasText: "为什么测试这么久" })).toHaveCount(0);
});

// 目的：卡片不能自己抢输入框；潜在缺陷：一打开会话，卡片里的脚本就往输入框里塞字。
test("没点过卡片时，卡片里的脚本填不了输入框", async ({ page, request }) => {
  await open(page, request, [widgetCall("w", { code: `<p>自己发</p><script>sendPrompt("抢输入框")</script>` }), text("看图", true)]);
  await expect(frame(page).getByText("自己发")).toBeVisible();
  await page.waitForTimeout(400);
  await expect(composer(page)).not.toContainText("抢输入框");
});

test("收起再展开、放大再退出，卡片里的进度都还在", async ({ page, request }) => {
  await open(page, request, [widgetCall("w", { code: COUNTER }), text("看图", true)]);
  await frame(page).getByRole("button", { name: /点了/ }).click();
  await expect(frame(page).getByText("点了 1 次")).toBeVisible();
  const head = page.locator('[data-slot="widget-head"]');
  await head.click();
  await expect(page.locator('[data-slot="widget-frame"]')).toHaveCount(0);
  await head.click();
  await expect(frame(page).getByText("点了 1 次")).toBeVisible();

  await page.getByRole("button", { name: "放大" }).click();
  const enlarged = page.locator('[data-slot="widget-enlarged"] iframe').contentFrame();
  await enlarged.getByText("点了 1 次").click();
  await expect(enlarged.getByText("点了 2 次")).toBeVisible();
  await page.getByRole("button", { name: "退出放大" }).click();
  await expect(frame(page).getByText("点了 2 次")).toBeVisible();
});

test("点到没走到的代码才报错时，卡片留着，可以让 Agent 修复", async ({ page, request }) => {
  await open(page, request, [widgetCall("w", { code: `<button onclick="missing()">展开明细</button>` }), text("看图", true)]);
  await expect(page.locator('[data-slot="widget-broken"]')).toHaveCount(0);
  await frame(page).getByRole("button", { name: "展开明细" }).click();
  await page.locator('[data-slot="widget-broken"]').getByRole("button", { name: "让 Agent 修复" }).click();
  await expect(composer(page)).toContainText("卡片「耗时」运行时出错");
  await expect(composer(page)).toContainText("missing is not defined");
});

test("加载不出来时显示当时的截图，可以重新加载", async ({ page, request }) => {
  let online = false;
  await page.route("https://cdn.jsdelivr.net/**", (route) => online ? route.fulfill({ contentType: "text/javascript", body: "window.lib = 1;" }) : route.abort());
  await open(page, request, [widgetCall("w", { code: `<p id="p">等库</p><script src="https://cdn.jsdelivr.net/npm/x/x.js"></script><script>p.textContent = "库到了 " + lib</script>` }), text("看图", true)]);
  const fallback = page.locator('[data-slot="widget-unavailable"]');
  await expect(fallback.getByRole("img", { name: "耗时" })).toBeVisible();
  online = true;
  await fallback.getByRole("button", { name: "重新加载" }).click();
  await expect(frame(page).getByText("库到了 1")).toBeVisible();
});

// 目的：卡片拿不到应用的任何东西；潜在缺陷：框与应用同源，模型写的脚本能读界面与本机存储。
test("卡片碰不到应用页面与存储", async ({ page, request }) => {
  await open(page, request, [widgetCall("w", { code: `<p id="p"></p><script>
    const probe = (run) => { try { return String(run()); } catch (error) { return error.name; } };
    p.textContent = [probe(() => parent.document.title), probe(() => top.localStorage.length), probe(() => localStorage.length)].join(",");
  </script>` }), text("看图", true)]);
  await expect(frame(page).locator("#p")).toHaveText("SecurityError,SecurityError,SecurityError");
});

test("图表卡片的观感", async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const rows = [["检索代码", 38], ["改代码", 74], ["跑测试", 126], ["等审批", 21]].map(([name, value]) => `<button class="row" onclick="sendPrompt('「${name}」为什么花了这么久？')"><span>${name}</span><i style="width:${Number(value) * 3}px"></i><b>${value}s</b></button>`).join("");
  const code = `<style>.row{display:flex;align-items:center;gap:12px;width:100%;border:0;background:none;padding:6px 0}.row span{width:72px;text-align:left}.row i{height:16px;border-radius:0 4px 4px 0;background:var(--color-accent)}.row b{color:var(--color-text-muted);font-weight:400}</style><div>${rows}</div>`;
  await open(page, request, [text("这次运行慢在测试上：", true), widgetCall("w", { code, height: 152 }), text("跑测试占了将近一半时间，点任意一行可以追问。", true)]);
  await expect(frame(page).getByText("跑测试")).toBeVisible();
  await page.screenshot({ path: test.info().outputPath("chart-light.png") });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(300);
  await page.screenshot({ path: test.info().outputPath("chart-dark.png") });
});

test("切换深浅色时卡片跟着变", async ({ page, request }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await open(page, request, [widgetCall("w", { code: `<p id="p" style="color:var(--color-text)">文字</p>` }), text("看图", true)]);
  const color = () => frame(page).locator("#p").evaluate((element) => getComputedStyle(element).color);
  await expect.poll(color).toBe("rgb(10, 10, 10)");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect.poll(color).toBe("rgb(250, 250, 250)");
  await page.screenshot({ path: test.info().outputPath("dark.png") });
});
