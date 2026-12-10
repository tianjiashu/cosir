import { expect, test } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";
import { seedState } from "./transport-fixtures";
import { activity, assistantMessage, outcome, toolCallPart, transportState, userMessage } from "../unit/transport-fixtures";

test("同路径多次操作：卡片给本回合净变化，逐次操作降一层，过程详情仍逐条保留", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 49, title: "文件操作" } });
  const keyErrors: string[] = [];
  page.on("console", message => { if (/same key|unique.*key/i.test(message.text())) keyErrors.push(message.text()); });
  await seedState(request, 49, transportState({
    messages: [userMessage("u", 1), assistantMessage("a", 1, [toolCallPart("changes", "edit_file", {
      status: "completed", args: { path: "a.ts" }, displayData: { kind: "file-changes", changes: [
        { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified", insertions: 1, deletions: 1, patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-start\n+middle\n" },
        { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified", insertions: 1, deletions: 1, patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-middle\n+final\n", net: { insertions: 1, deletions: 1, patch: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-start\n+final\n" } },
      ] },
    })], outcome("completed"))], activity: activity(1, "completed"),
  }));
  await page.goto("/sessions/49");
  const card = page.locator('[data-slot="changes-card"]');
  // 展开文件看到的是从回合起点算起的一份 diff：没有中间那次的痕迹。
  // 文件行是展开按钮（带 aria-expanded），行尾另有「打开」文件。
  await card.locator("button[aria-expanded]", { hasText: "a.ts" }).click();
  await expect(card).toContainText("final");
  await expect(card).not.toContainText("middle");
  // 逐次操作降一层，点开才看得到中间状态。
  await card.getByRole("button", { name: "本回合 2 次操作" }).click();
  await expect(card.locator("ol > li")).toHaveCount(2);
  await expect(card).toContainText("middle");
  await page.locator('[data-slot="activity-head"]').click();
  const call = page.locator('[data-tool-call-id="changes"]');
  const row = call.locator('[data-slot="call-row"]');
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  await expect(call.locator("section")).toHaveCount(2);
  expect(keyErrors).toEqual([]);
});
