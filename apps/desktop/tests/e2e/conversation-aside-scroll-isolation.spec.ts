import { expect, test, type APIRequestContext, type Page } from "@playwright/test";

import type { TransportDeliverable, TransportState } from "@/lib/assistant/contract";

import { API_ORIGIN as origin } from "./e2e-env";
import { seedState } from "./transport-fixtures";

/**
 * 会话侧栏与对话的滚动隔离：在侧栏里拖卡片、键盘排序、点击、滚滚轮都不带动对话，对话自己滚动也不带偏侧栏。
 * 侧栏一旦放回对话滚动容器里（哪怕用 sticky 粘住），这里的用例就会失败；两种摆放各跑一遍。
 */
const SESSION_ID = 4401;
const TURNS = 10;
const ACTIVITY_OUTCOME = { status: "completed" as const, endReason: "end", error: null };
const LAUNCH = { modelConfigId: null, reasoningEffort: null };
/** 四条产出让「产出」比「后台任务」高一倍多：卡片高度不同才能暴露拖动时的缩放。 */
const OUTPUTS: TransportDeliverable[] = ["a.html", "b.png", "c.md", "d.txt"].map((name) => (
  { type: "file", key: `/demo/${name}`, caption: null, workspacePath: name, absolutePath: `/demo/${name}`, kind: "text", size: 10, width: null, height: null }
));
const PLACEMENTS = [["docked", 1600], ["floating", 1100]] as const;

function longConversation(): TransportState {
  const messages: TransportState["messages"] = [];
  for (let index = 0; index < TURNS; index += 1) {
    messages.push({ id: `u-${index}`, role: "user", parts: [{ type: "text", text: `历史问题 ${index}` }], turn: index + 1, inherited: false, origin: null, clientMessageId: null, outcome: null });
    messages.push({
      id: `assistant-turn-${index + 1}`, role: "assistant", turn: index + 1, inherited: false, origin: null, clientMessageId: null, outcome: { ...ACTIVITY_OUTCOME, durationMs: 0 },
      parts: [
        ...(index === 0 ? [{ type: "tool-call", toolCallId: "call-files", toolName: "present_deliverables", presentation: "quiet", args: { items: OUTPUTS.map((item) => ({ target: item.key })) }, status: "completed", awaitingUser: false, deliverables: OUTPUTS }] : []),
        { type: "text", status: "completed", finalReply: true, text: Array.from({ length: 10 }, (_, line) => `回答 ${index} 的第 ${line} 段。${"内容".repeat(30)}`).join("\n\n") },
      ],
    } as TransportState["messages"][number]);
  }
  return {
    title: "滚动隔离", messages, messageOffset: 0,
    activity: { modelActivity: null, turn: TURNS, resumable: false, ...ACTIVITY_OUTCOME, launch: LAUNCH, startedAt: "2026-10-27T00:00:00.000Z" },
    queuedMessages: [], contextUsage: null, outputs: [], lineage: { startedSessions: [] },
    terminal: { permissionMode: "request_approval", sessions: [], approvals: [] }, background: { tasks: [], foregroundWaits: [] },
  };
}

const viewportOf = (page: Page) => page.locator(".aui-thread-root .overflow-y-auto").first();
const scrollTop = (page: Page) => viewportOf(page).evaluate((element) => element.scrollTop);
const gapToBottom = (page: Page) => viewportOf(page).evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
const rail = (page: Page) => page.getByRole("complementary", { name: "会话侧栏" });
const outputs = (page: Page) => page.getByRole("region", { name: "产出" });
const handle = (page: Page) => page.getByRole("button", { name: "拖动排序：产出" });
const cardOrder = (page: Page) => rail(page).locator("[data-aside-card]").evaluateAll((cards) => cards.map((card) => card.getAttribute("data-aside-card")));

async function open(page: Page, request: APIRequestContext, placement: "docked" | "floating", width: number): Promise<void> {
  await request.post(`${origin}/__test__/reset`);
  await request.post(`${origin}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "滚动隔离" } });
  await seedState(request, SESSION_ID, longConversation());
  await request.post(`${origin}/__test__/seed-background-tasks`, {
    data: {
      sessionId: SESSION_ID,
      entries: [{ toolCallId: "call-done", label: "npm run lint", status: "completed", startedAt: new Date(Date.now() - 90_000).toISOString(), endedAt: new Date(Date.now() - 60_000).toISOString() }],
      foregroundWaits: [],
    },
  });
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.getByText(`历史问题 ${TURNS - 1}`, { exact: true })).toBeVisible();
  await expect.poll(() => gapToBottom(page)).toBeLessThan(3);
  if (placement === "floating") await page.getByRole("button", { name: /^会话侧栏/ }).click();
  await expect(rail(page)).toHaveAttribute("data-conversation-aside", placement);
  await expect(outputs(page)).toContainText("a.html");
}

/** 滚到历史中段并等虚拟列表的测量补偿落定：之后 scrollTop 再变就只可能是被带动的。 */
async function settleInMiddle(page: Page): Promise<number> {
  await viewportOf(page).evaluate((element) => { element.scrollTop = element.scrollHeight / 2; });
  let previous = -1;
  await expect.poll(async () => {
    const current = await scrollTop(page);
    const settled = current === previous;
    previous = current;
    return settled;
  }, { intervals: [200] }).toBe(true);
  return previous;
}

/** 按住「产出」的手柄，分步移到离起点 `dy` 处（不松手），返回指针此刻的 y。 */
async function dragOutputsBy(page: Page, dy: number): Promise<number> {
  await outputs(page).hover();
  const box = (await handle(page).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + dy, { steps: 10 });
  return y + dy;
}

const handleCenterY = async (page: Page) => {
  const box = (await handle(page).boundingBox())!;
  return box.y + box.height / 2;
};

for (const [placement, width] of PLACEMENTS) {
  test.describe(placement, () => {
    test.beforeEach(({ page, request }) => open(page, request, placement, width));

    // 潜在缺陷：拖动库把对话当成侧栏的滚动祖先，指针靠近顶部就自动滚走对话；拖过不同高度的卡片时被压扁或拉长。
    test("拖动卡片：对话不动，卡片保持原高、手柄跟着指针，放下后换位", async ({ page }) => {
      const before = await settleInMiddle(page);
      const height = (await outputs(page).boundingBox())!.height;
      expect(await cardOrder(page)).toEqual(["context", "background-tasks", "outputs"]);

      const upY = await dragOutputsBy(page, -85);
      // 自动滚动按定时器持续推进，停住一会儿才看得出来。
      await page.waitForTimeout(400);
      expect(await scrollTop(page)).toBe(before);
      expect((await outputs(page).boundingBox())!.height).toBeCloseTo(height, 0);
      expect(Math.abs(await handleCenterY(page) - upY)).toBeLessThan(2);
      await page.mouse.up();
      await expect.poll(() => cardOrder(page)).toEqual(["context", "outputs", "background-tasks"]);

      const downY = await dragOutputsBy(page, 80);
      await page.waitForTimeout(400);
      expect(await scrollTop(page)).toBe(before);
      expect((await outputs(page).boundingBox())!.height).toBeCloseTo(height, 0);
      expect(Math.abs(await handleCenterY(page) - downY)).toBeLessThan(2);
      await page.mouse.up();
      await expect.poll(() => cardOrder(page)).toEqual(["context", "background-tasks", "outputs"]);
    });

    // 潜在缺陷：拖动中回复还在输出、对话自己往下滚，拖动库按对话的滚动量换算坐标，卡片脱离指针。
    test("拖动中对话自己滚动，卡片仍跟着指针", async ({ page }) => {
      await settleInMiddle(page);
      const pointerY = await dragOutputsBy(page, -40);
      for (const delta of [-60, 150]) {
        await viewportOf(page).evaluate((element, delta) => { element.scrollTop += delta; }, delta);
        await page.waitForTimeout(150);
        expect(Math.abs(await handleCenterY(page) - pointerY)).toBeLessThan(2);
      }
      await page.mouse.up();
    });

    // 潜在缺陷：键盘排序走拖动库的另一条滚动路径，不受自动滚动开关约束，方向键把对话滚走。
    test("键盘排序：对话不动，卡片换位", async ({ page }) => {
      const before = await settleInMiddle(page);
      for (const [key, order] of [["ArrowUp", ["context", "outputs", "background-tasks"]], ["ArrowDown", ["context", "background-tasks", "outputs"]]] as const) {
        await handle(page).focus();
        await page.keyboard.press("Space");
        await expect(handle(page)).toHaveAttribute("aria-pressed", "true");
        // dnd-kit 的键盘传感器在拿起后的下一轮事件循环才挂上按键监听。
        await page.waitForTimeout(200);
        await page.keyboard.press(key);
        // 滚动若发生是平滑的，等它走完再判定。
        await page.waitForTimeout(500);
        expect(await scrollTop(page)).toBe(before);
        await page.keyboard.press("Space");
        await expect.poll(() => cardOrder(page)).toEqual(order);
      }
    });

    // 潜在缺陷：点侧栏被当成用户在翻看对话，发送后跟随中断，回复长到视野下面。
    test("发送后跟随中点侧栏，跟随不中断", async ({ page }) => {
      const released: string[] = [];
      page.on("console", (message) => { if (message.text().includes("thread_follow_released")) released.push(message.text()); });
      await page.getByLabel("消息输入").click();
      await page.keyboard.insertText("long-reply 点侧栏");
      await page.keyboard.press("Enter");
      await expect(page.getByText("第 0 段：持续生成的长回复。", { exact: true })).toBeVisible();
      await outputs(page).getByRole("button", { name: "产出", exact: true }).click();
      await expect(outputs(page)).not.toContainText("a.html");
      await expect(page.locator('[data-slot="prose-part"]').last()).toContainText("第 47 段");
      // 跟随按自己的规则结束（你的消息顶到上方），不是被这次点击打断。
      await expect.poll(() => released.length).toBe(1);
      expect(released[0]).toContain("capped");
    });

    test("滚轮停在侧栏上不带动对话，停在对话上照常滚动", async ({ page }) => {
      const before = await settleInMiddle(page);
      const box = (await rail(page).boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + 30);
      await page.mouse.wheel(0, 200);
      await page.waitForTimeout(300);
      expect(await scrollTop(page)).toBe(before);
      // 侧栏正下方的空白仍属于对话：盖在上面的那一层不拦指针。
      await page.mouse.move(box.x + box.width / 2, box.y + box.height + 60);
      await page.mouse.wheel(0, 200);
      await expect.poll(() => scrollTop(page)).toBeGreaterThan(before + 100);
    });
  });
}
