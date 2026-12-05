import { expect, test, type Locator } from "@playwright/test";
import type { Editor, JSONContent } from "@tiptap/core";

import { completedState, seedState } from "./transport-fixtures";
import { API_ORIGIN } from "./e2e-env";
import { appKeys } from "./app-keys";

const file = { type: "capsuleToken", attrs: { capsule: {
  kind: "file",
  path: "/workspace/very-long-attachment-filename-that-needs-truncation.md",
} } };
const skill = { type: "capsuleToken", attrs: { capsule: { kind: "skill", name: "review-code" } } };
const reference = { type: "capsuleToken", attrs: { capsule: {
  kind: "ref", path: "src/very-long-component-name-that-needs-truncation.tsx", lines: "12-28",
} } };

async function setDocument(input: Locator, content: JSONContent[]) {
  await input.evaluate(async (element, content) => {
    // 经真实编辑器装配视图，不伪造胶囊 DOM；文件接纳入口由 composer-behavior 覆盖。
    const editor = (element as HTMLElement & { editor: Editor }).editor;
    editor.commands.setContent({ type: "doc", content });
  }, content);
}

test.beforeEach(async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 100, title: "行内标签" } });
  await seedState(request, 100, completedState(70, {
    id: "history-user",
    parts: [{ type: "text", text: '查看 <ref path="src/main.ts" />', status: "completed" }],
  }, [{ type: "text", text: "历史回复", status: "completed" }]));
  await page.goto("/sessions/100");
  await expect(page.getByLabel("消息输入", { exact: true })).toBeEditable();
});

for (const theme of ["light", "dark"]) {
  for (const width of [1280, 640]) {
    test(`${theme} ${width}px：混排不抬高行距，长名称保留后缀，历史引用不变`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
      const input = page.getByLabel("消息输入", { exact: true });
      const history = page.locator('[data-role="user"] [data-workspace-reference]');
      const historyStyle = () => history.evaluate(element => {
        const style = getComputedStyle(element);
        return [element.className, style.height, style.fontSize, style.borderRadius, style.padding];
      });
      const before = await historyStyle();
      await setDocument(input, [
        { type: "paragraph", content: [{ type: "text", text: "正文行高参考" }] },
        { type: "paragraph", content: [{ type: "text", text: "使用 " }, skill, { type: "text", text: " 检查" }] },
        { type: "paragraph", content: [file] },
        { type: "paragraph", content: [reference] },
      ]);
      await expect(input.locator("[data-inline-token]")).toHaveCount(3);
      const metrics = await input.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return {
          lines: [...element.querySelectorAll("p")].map(p => p.getBoundingClientRect().height),
          tokens: [...element.querySelectorAll("[data-inline-token]")].map(token => {
            const rect = token.getBoundingClientRect();
            return {
              height: rect.height,
              labelHeight: token.querySelector(".cosir-inline-token-label")!.getBoundingClientRect().height,
              fits: rect.left >= bounds.left && rect.right <= bounds.right,
            };
          }),
          overflow: element.scrollWidth > element.clientWidth,
        };
      });
      expect(metrics.lines[0]).toBe(24);
      expect(metrics.lines[1]).toBe(metrics.lines[0]);
      expect(metrics.tokens.every(token => token.height === 24 && token.fits)).toBe(true);
      expect(metrics.tokens.every(token => token.labelHeight <= 22)).toBe(true);
      expect(metrics.overflow).toBe(false);
      // 截断后结尾与扩展名仍可见（与交付物胶囊同一条规则，见 `MiddleTruncate`）。
      await expect(input.locator('[data-slot="middle-truncate"] > span:last-child')).toHaveText(["tion.md", "tion.tsx"]);
      await expect(input.locator(".cosir-inline-token-detail")).toHaveText(" · L12–28");
      expect(await historyStyle()).toEqual(before);
      // 历史引用与输入框共用同一胶囊外观。
      await expect(history.locator("[data-inline-token]")).toHaveCount(1);
      await input.screenshot({ path: testInfo.outputPath("tokens.png"), animations: "disabled" });
      await input.locator('[data-capsule-token][data-capsule-kind="file"] [data-inline-token]').first().hover();
      await expect(page.getByRole("tooltip")).toContainText("very-long-attachment-filename-that-needs-truncation.md");
    });
  }
}

for (const [name, token, removeLabel] of [
  ["附件", file, "移除附件 very-long-attachment-filename-that-needs-truncation.md"],
  ["Skill", skill, "移除 Skill review-code"],
  ["引用", reference, "移除引用 very-long-component-name-that-needs-truncation.tsx"],
] as const) {
  test(`${name}：立即删除与后续输入分别撤销，重做和焦点正常`, async ({ page }) => {
    const input = page.getByLabel("消息输入", { exact: true });
    await setDocument(input, [{ type: "paragraph", content: [
      { type: "text", text: "前 " }, token, { type: "text", text: " 后" },
    ] }]);
    await input.getByRole("button", { name: removeLabel, exact: true }).click();
    await expect(input).toBeFocused();
    await expect(input).toHaveText("前  后");
    await page.keyboard.insertText("新");
    await expect(input).toHaveText("前 新 后");
    const keys = await appKeys(page);
    await input.press(keys.editing("mod+z"));
    await expect(input).toHaveText("前  后");
    await input.press(keys.editing("mod+z"));
    await expect(input.locator("[data-inline-token]")).toHaveCount(1);
    await input.press(keys.editing("mod+shift+z"));
    await expect(input).toHaveText("前  后");
    await input.press(keys.editing("mod+shift+z"));
    await expect(input).toHaveText("前 新 后");
  });
}

test("粘贴胶囊文本解析为原子节点，代码里的同形标签保持原文", async ({ page }) => {
  const input = page.getByLabel("消息输入", { exact: true });
  await input.focus();
  await input.evaluate(element => {
    const data = new DataTransfer();
    data.setData("text/plain", '看 <file path="/tmp/notes.md" /> 和 `<file path="/tmp/literal.md" />`');
    element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(input.locator('[data-capsule-token][data-capsule-kind="file"]')).toHaveCount(1);
  await expect(input).toContainText("notes.md");
  await expect(input).toContainText('<file path="/tmp/literal.md" />');
});

test("键盘可聚焦查看和移除，禁用编辑器不能移除", async ({ page }) => {
  const input = page.getByLabel("消息输入", { exact: true });
  await setDocument(input, [{ type: "paragraph", content: [skill, reference] }]);
  await input.focus();
  await page.keyboard.press("Tab");
  const remove = input.getByRole("button", { name: "移除 Skill review-code" });
  await expect(remove).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(input.locator('[data-capsule-token][data-capsule-kind="skill"]')).toHaveCount(0);
  await expect(input).toBeFocused();
  await input.evaluate(element => (element as HTMLElement & { editor: Editor }).editor.setEditable(false, false));
  // 绕过父级 disabled 外观，验证事务边界仍拒绝只读编辑器中的删除。
  await input.getByRole("button", { name: /移除引用/ }).evaluate(element => (element as HTMLButtonElement).click());
  await expect(input.locator("[data-workspace-reference]")).toHaveCount(1);
});
