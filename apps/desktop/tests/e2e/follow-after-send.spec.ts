import { expect, test, type Locator, type Page } from "@playwright/test";

import type { TransportState } from "@/lib/assistant/contract";

import { API_ORIGIN as origin } from "./e2e-env";

/**
 * 发送后跟随（FollowAfterSend）：发送时画面不跳、不插占位空白，消息留在输入框上方；回复贴底往上长，你的消息顶边
 * 碰到视口顶部渐隐带之下就停；你自己滚动就不再跟随；翻看历史时发送先回到底部。
 * 回复内容由测试服务器的 `long-reply` 前缀分块推出（8 块、每块 6 段，块间约 0.4 秒）。
 */
const SESSION_ID = 4301;
const TURNS = 8;
const ACTIVITY_OUTCOME = { status: "completed" as const, endReason: "end", error: null, usage: null, contextWindowTotal: null };
const LAUNCH = { modelConfigId: null, reasoningEffort: null };
/** 与 FollowAfterSend 的停下边距、顶部渐隐带（h-6）同值。 */
const CAP_MARGIN_PX = 24;

/** 撑满一屏以上的已完成历史：打开时落在底部，发送前「回到底部」不可用。 */
function history(): TransportState {
  const messages: TransportState["messages"] = [];
  for (let index = 0; index < TURNS; index += 1) {
    messages.push({ id: `u-${index}`, role: "user", parts: [{ type: "text", text: `历史问题 ${index}` }], turn: index + 1, inherited: false, clientMessageId: null, source: null, outcome: null });
    messages.push({
      id: `assistant-turn-${index + 1}`, role: "assistant", turn: index + 1, inherited: false, clientMessageId: null, source: null,
      outcome: { ...ACTIVITY_OUTCOME, durationMs: 0 },
      parts: [{ type: "text", text: Array.from({ length: 6 }, (_, line) => `历史回答 ${index} 的第 ${line} 段。`).join("\n\n"), finalReply: true }],
    } as TransportState["messages"][number]);
  }
  return {
    title: "发送后跟随", messages, messageOffset: 0,
    activity: { modelActivity: null, turn: TURNS, resumable: false, ...ACTIVITY_OUTCOME, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
    queuedMessages: [], outputs: [], lineage: { startedSessions: [] },
    terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
  };
}

const viewportOf = (page: Page) => page.locator(".aui-thread-root .overflow-y-auto").first();
const gapToBottom = (viewport: Locator) => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
/**
 * 用户消息顶边相对视口顶的距离。在页面里一次查找并测量：提交中的乐观消息会被后端消息替换（换节点），
 * 先定位再测量的两步之间节点可能已脱离文档。
 */
const rowTop = (page: Page, text: string) => viewportOf(page).evaluate((viewport, text) => {
  const row = [...viewport.querySelectorAll('[data-role="user"]')].find((element) => element.textContent?.includes(text))!;
  return row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
}, text);

async function openAtBottom(page: Page): Promise<Locator> {
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByText(`历史问题 ${TURNS - 1}`, { exact: true })).toBeVisible();
  const viewport = viewportOf(page);
  await expect.poll(() => gapToBottom(viewport)).toBeLessThan(3);
  return viewport;
}

async function send(page: Page, text: string): Promise<void> {
  const input = page.getByLabel("消息输入");
  await input.click();
  await page.keyboard.insertText(text);
  await page.keyboard.press("Enter");
}

test.beforeEach(async ({ request }) => {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "发送后跟随" } });
  await request.post(`${origin}/__test__/seed-state`, { data: { sessionId: SESSION_ID, state: history() } });
});

// 目的：发送不该让画面飞走；潜在缺陷：消息被顶到视口顶端并在下面插一大片空白（顶部锚点），或回复长出视野后不跟。
test("在底部发送：消息留在输入框上方、没有占位空白，回复贴底增长，消息顶到上方就停", async ({ page }) => {
  const viewport = await openAtBottom(page);
  await send(page, "long-reply 在底部发送");

  // 刚发出：消息没有被顶到视口顶端，也没有占位空白。回复第一块约 0.1 秒后就到、会把消息往上推一段，
  // 所以只断言「不在顶部」，不断言具体位置。
  await expect(page.getByText("long-reply 在底部发送", { exact: true })).toBeVisible();
  expect(await rowTop(page, "long-reply 在底部发送")).toBeGreaterThan(CAP_MARGIN_PX + 100);
  await expect(page.locator("[data-aui-top-anchor-reserve]")).toHaveCount(0);

  // 回复刚开始长：贴底跟随。
  await expect(page.getByText("第 0 段：持续生成的长回复。", { exact: true })).toBeVisible();
  await expect.poll(() => gapToBottom(viewport)).toBeLessThan(3);

  // 回复写完：消息停在顶部渐隐带之下，之后的内容在视野之下，「回到底部」可用。
  await expect(page.locator('[data-slot="prose-part"]').last()).toContainText("第 47 段");
  await expect.poll(() => rowTop(page, "long-reply 在底部发送")).toBeCloseTo(CAP_MARGIN_PX, -1);
  expect(await gapToBottom(viewport)).toBeGreaterThan(100);
  await expect(page.getByRole("button", { name: "回到底部", exact: true })).toBeEnabled();

  // 到底后回复末尾紧接输入框，中间没有空白。
  await page.getByRole("button", { name: "回到底部", exact: true }).click({ scroll: "none" });
  await expect.poll(() => gapToBottom(viewport)).toBeLessThan(3);
  const blank = await page.evaluate(() => {
    const rows = [...document.querySelectorAll(".aui-thread-root [data-index]")];
    const footer = document.querySelector('[data-slot="thread-footer"]')!;
    return footer.getBoundingClientRect().top - rows.at(-1)!.getBoundingClientRect().bottom;
  });
  expect(blank).toBeLessThan(80);
});

// 目的：跟随不和用户抢；潜在缺陷：用户往上翻着看时，新内容又把视口拽回底部。
test("跟随中自己往上滚动就不再跟随", async ({ page }) => {
  const viewport = await openAtBottom(page);
  await send(page, "long-reply 中途上滚");
  await expect(page.getByText("第 0 段：持续生成的长回复。", { exact: true })).toBeVisible();
  const box = (await viewport.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 3);
  await page.mouse.wheel(0, -400);
  await expect.poll(() => gapToBottom(viewport)).toBeGreaterThan(100);
  const scrolled = await viewport.evaluate((el) => el.scrollTop);
  await expect(page.locator('[data-slot="prose-part"]').last()).toContainText("第 47 段");
  expect(await viewport.evaluate((el) => el.scrollTop)).toBeCloseTo(scrolled, 0);
});

// 目的：翻看历史时发出的消息要看得见；潜在缺陷：按视野里的旧消息算停下位置，停在历史中间。
test("翻看历史时发送：回到底部，消息留在输入框上方", async ({ page }) => {
  const viewport = await openAtBottom(page);
  await viewport.evaluate((el) => { el.scrollTop = 0; });
  await expect(page.getByRole("button", { name: "回到底部", exact: true })).toBeEnabled();
  await send(page, "翻看历史时发送");
  await expect(page.getByText("翻看历史时发送", { exact: true })).toBeVisible();
  await expect(page.getByText("streaming response", { exact: true })).toBeVisible();
  await expect.poll(() => gapToBottom(viewport)).toBeLessThan(3);
  // 短回复写完：消息没有被钉到顶部，整条露在输入框之上。
  expect(await rowTop(page, "翻看历史时发送")).toBeGreaterThan(CAP_MARGIN_PX + 100);
  const above = await viewport.evaluate((element) => {
    const row = [...element.querySelectorAll('[data-role="user"]')].find((user) => user.textContent?.includes("翻看历史时发送"))!;
    return element.querySelector('[data-slot="thread-footer"]')!.getBoundingClientRect().top - row.getBoundingClientRect().bottom;
  });
  expect(above).toBeGreaterThan(0);
});
