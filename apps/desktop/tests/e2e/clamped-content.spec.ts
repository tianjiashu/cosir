import { expect, test, type Locator, type Page } from "@playwright/test";

import type { TransportMessagePart } from "../../lib/assistant/contract";
import { toolCallPart } from "../unit/transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { completedState, seedState } from "./transport-fixtures";

/**
 * 长内容收起只有一条规则（`components/ui/clamped-content.tsx`）：收起后连同按钮还不比全文矮，就完整显示，不变淡、不给按钮。
 * 潜在缺陷：公式为防裁切多留的几像素被当成没显示完，一行字也出现「显示全部」；只多出一点就收起，按钮占的地方比藏掉的还多。
 */
const SESSION_ID = 42;
const TOGGLE = { name: "显示全部" } as const;
const lines = (count: number) => Array.from({ length: count }, (_, index) => `第${index + 1}条要求`).join("\\\n");
const quoted = (text: string) => `<quote source="reply" text="${text.replaceAll("\n", "&#10;")}" />\n说说`;

async function open(page: Page, user: string, reply: TransportMessagePart[] = [{ type: "text", text: "好的。", status: "completed", finalReply: true } as TransportMessagePart]) {
  await page.request.post(`${API_ORIGIN}/__test__/reset`);
  await page.request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: SESSION_ID, title: "收起" } });
  await seedState(page.request, SESSION_ID, completedState(1, { id: "u-1", parts: [{ type: "text", text: user, status: "completed" }] }, reply));
  await page.goto(`/sessions/${SESSION_ID}`);
  await expect(page.locator('[data-role="user"]')).toBeVisible();
}

const bubble = (page: Page) => page.locator('[data-slot="user-message-bubble"]');
const quote = (page: Page) => page.locator("[data-quote-block]");
const height = async (locator: Locator) => (await locator.boundingBox())!.height;

/** 收起时：连同按钮比展开的正文矮；展开、收起来回都对。 */
async function expectWorthwhile(scope: Locator) {
  const toggle = scope.getByRole("button", TOGGLE);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const collapsed = await height(scope);
  await toggle.click();
  await expect(scope.getByRole("button", { name: "收起" })).toHaveAttribute("aria-expanded", "true");
  const expanded = await height(scope) - 28;
  expect(collapsed).toBeLessThan(expanded);
  await scope.getByRole("button", { name: "收起" }).click();
  await expect(toggle).toBeVisible();
  expect(await height(scope)).toBe(collapsed);
}

/** 完整显示：没有按钮，也没有变淡或裁掉的部分。 */
async function expectWhole(scope: Locator) {
  await expect(scope).toBeVisible();
  await expect(scope.getByRole("button", { name: /显示全部|收起|展开/ })).toHaveCount(0);
  expect(await scope.evaluate((root) => [...root.querySelectorAll("*")].filter((element) => {
    const style = getComputedStyle(element);
    return style.maskImage !== "none" || (style.maxHeight !== "none" && element.scrollHeight > element.clientHeight + 1);
  }).length)).toBe(0);
}

for (const [name, text] of [
  ["一行字带公式", "$$ROI$$ 怎么算？"],
  ["一行字带分式", "$$\\frac{a}{b}$$ 怎么算？"],
  ["刚好 10 行", lines(10)],
] as const) test(`用户消息：${name}，完整显示`, async ({ page }) => {
  await open(page, text);
  await expectWhole(bubble(page));
});

test("用户消息：11 行起收起，比全文矮；窗口变窄折成更多行时也收起", async ({ page }) => {
  await open(page, lines(11));
  await expectWorthwhile(bubble(page));

  await page.setViewportSize({ width: 1400, height: 900 });
  await open(page, "这句话写得比较长，窗口够宽时放得下。".repeat(16));
  await expectWhole(bubble(page));
  await page.setViewportSize({ width: 420, height: 900 });
  await expect(bubble(page).getByRole("button", TOGGLE)).toBeVisible();
  await page.setViewportSize({ width: 1400, height: 900 });
  await expectWhole(bubble(page));
});

for (const [name, text] of [["带公式的一行", "$$ROI$$ 是多少"], ["一行代码", "```ts\nconst a=1\n```"], ["三行", lines(3)]] as const) test(`引文：${name}，完整显示`, async ({ page }) => {
  await open(page, quoted(text));
  await expectWhole(quote(page));
});

test("引文：五行收起，展开后还能收起", async ({ page }) => {
  await open(page, quoted(lines(5)));
  await expectWorthwhile(quote(page));
});

// 潜在缺陷：引文展开后整条消息变长、自己又收起来，点了「显示全部」仍没显示全，要再点一次。
test("长引文：点一次「显示全部」就看得到全文与后面的话", async ({ page }) => {
  await open(page, quoted(lines(20)));
  await expect(bubble(page).getByRole("button", TOGGLE)).toHaveCount(1);
  await quote(page).getByRole("button", TOGGLE).click();
  await expect(bubble(page).getByRole("button", TOGGLE)).toHaveCount(0);
  await expect(bubble(page).locator("[data-clamped]")).toHaveCount(0);

  await quote(page).getByRole("button", { name: "收起" }).click();
  await expect(bubble(page).getByRole("button", TOGGLE)).toHaveCount(1);
  await expect(bubble(page).getByRole("button", { name: "收起" })).toHaveCount(0);
});

// 列表行高固定，逐个行数试过上限附近：要么完整显示，要么收起后确实更矮。
test("工具详情：上限附近的每个长度都不白收", async ({ page }) => {
  let whole = 0;
  let clamped = 0;
  for (const count of [11, 12, 13, 14, 15, 16, 17, 18]) {
    const files = Array.from({ length: count }, (_, index) => ({ path: `src/file-${index}.ts` }));
    await open(page, "找文件", [
      toolCallPart("find", "find_files", { status: "completed", displayData: { kind: "file-list", files, pattern: "*.ts", path: ".", page: { offset: 0, total: count }, match_count: count } }),
      { type: "text", text: "好了。", status: "completed", finalReply: true } as TransportMessagePart,
    ]);
    for (const slot of ["process-head", "activity-head", "call-row"]) {
      const head = page.locator(`[data-slot="${slot}"]`).first();
      if (await head.count() && await head.getAttribute("aria-expanded") === "false") await head.click();
    }
    const budget = page.locator('[data-slot="detail-budget"]').first();
    await expect(budget).toBeVisible();
    await page.waitForTimeout(300);
    if (await budget.getByRole("button", TOGGLE).count()) {
      clamped += 1;
      await expectWorthwhile(budget);
    } else {
      whole += 1;
      await expectWhole(budget);
    }
  }
  expect([whole > 0, clamped > 0]).toEqual([true, true]);
});

test("终端命令：三行完整显示，更长才收起", async ({ page }) => {
  for (const [count, clamped] of [[3, false], [6, true]] as const) {
    const command = Array.from({ length: count }, (_, index) => `echo step-${index}`).join("\n");
    await open(page, "跑一下", [
      toolCallPart("term", "execute_terminal", { status: "completed", args: { command }, displayData: { kind: "terminal-result", command, output: "ok\n", end: "exited", exit_code: 0 } }),
      { type: "text", text: "好了。", status: "completed", finalReply: true } as TransportMessagePart,
    ]);
    for (const slot of ["process-head", "activity-head", "call-row"]) {
      const head = page.locator(`[data-slot="${slot}"]`).first();
      if (await head.count() && await head.getAttribute("aria-expanded") === "false") await head.click();
    }
    const card = page.locator('[data-slot="terminal-card"]');
    await expect(card.locator("[data-terminal-command]")).toContainText("step-0");
    const toggle = card.getByRole("button", { name: /显示全部|显示完整命令/ });
    await expect(toggle).toHaveCount(clamped ? 1 : 0);
    if (clamped) await expectWorthwhile(card);
  }
});

// 潜在缺陷：按字数猜，宽屏上放得下也给按钮，点了什么都没变。
test("Skill 描述：看实际放不放得下，不看字数", async ({ page }) => {
  const detail = (description: string) => ({ name: "review", description, enabled: true, scope: "workspace", kind: "cosir", overrides: false, warnings: [], manual_only: false, has_scripts: false, standing: "effective", shadowed_by: null, content: "# 正文", also_at: [], directory: "/demo/.cosir/skills/review", metadata: {}, files: [], files_truncated: false });
  let description = "检查代码里的问题。".repeat(20);
  await page.route(`${API_ORIGIN}/workspaces/7/configuration/skills/review`, (route) => route.fulfill({ json: detail(description) }));
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.request.post(`${API_ORIGIN}/__test__/reset`);
  await page.goto("/workspaces/7/configuration/skills/review");
  await expect(page.getByRole("heading", { name: "review" })).toBeVisible();
  await expect(page.getByText("检查代码里的问题。")).toBeVisible();
  await expect(page.getByRole("button", { name: /展开全部描述|显示全部/ })).toHaveCount(0);

  description = "检查代码里的问题。".repeat(200);
  await page.reload();
  await page.getByRole("button", TOGGLE).click();
  await expect(page.getByRole("button", { name: "收起", exact: true })).toHaveAttribute("aria-expanded", "true");
});
