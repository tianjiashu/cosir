import { expect, test } from "@playwright/test";
import { API_ORIGIN } from "./e2e-env";
import { activity, assistantMessage, transportState, userMessage } from "../unit/transport-fixtures";

test("copying a diagram nested in a list retains its source", async ({ page, request, context }) => {
  const renderingErrors: string[] = [];
  page.on("pageerror", error => renderingErrors.push(`pageerror: ${error.message}`));
  page.on("console", message => { if (message.type() === "error") renderingErrors.push(`console: ${message.text()}`); });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "Nested diagram copy" } });
  const source = [
    "- Nested graphs:", "", "  ```mermaid", "  flowchart LR", "  A[Start] --> B[Finish]", "  ```", "",
    "  ```mermaid", "  flowchart TB", "  C[Third] --> D[Fourth]", "  ```", "",
    "- Sibling item",
  ].join("\n");
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 42,
    state: transportState({ messages: [userMessage("u", 1, "copy"), assistantMessage("a", 1, [{ type: "text", text: source, finalReply: true }])], activity: activity(1, "completed") }),
  } });
  await page.goto("/sessions/42");
  const reply = page.locator('[data-role="assistant"]');
  const renderedDiagrams = reply.locator('[data-streamdown="mermaid"] [role="img"] > svg');
  await expect(renderedDiagrams).toHaveCount(2, { timeout: 25000 });
  await expect(renderedDiagrams.first()).toBeVisible();
  await expect(renderedDiagrams.last()).toBeVisible();
  expect(renderingErrors, "reply rendering errors").toEqual([]);
  const registeredSource = await reply.evaluate(async root => {
    const modulePath = "/lib/text-selection/excerpt-blocks.ts";
    const { excerptBlocksIn } = await import(modulePath);
    return excerptBlocksIn(root as HTMLElement).map((block: { kind: string; source?: string }) => block.kind === "markdown" ? block.source : "").join("\n");
  });
  expect(registeredSource).toContain("flowchart LR");
  expect(registeredSource).toContain("flowchart TB");
  await reply.getByText("Nested graphs:").click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制回复", exact: true }).click();
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    return { html: await (await item.getType("text/html")).text(), text: await (await item.getType("text/plain")).text() };
  });
  expect(copied.text, `reply rendering errors: ${renderingErrors.join(" | ")}`).toContain("flowchart LR");
  expect(copied.text).toContain("A[Start] --> B[Finish]");
  expect(copied.text).toContain("flowchart TB");
  expect(copied.text).toContain("C[Third] --> D[Fourth]");
  expect(copied.text.indexOf("flowchart LR")).toBeLessThan(copied.text.indexOf("flowchart TB"));
  expect(copied.html.match(/<code class="language-mermaid">/g)).toHaveLength(2);
  expect(copied.html.indexOf("A[Start] --&gt; B[Finish]")).toBeLessThan(copied.html.indexOf("C[Third] --&gt; D[Fourth]"));
  expect(copied.html).not.toContain("<svg");
});

test("copying nested code and multiple display formulas keeps one semantic copy of each", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "Nested code copy" } });
  const source = [
    "Before formulas.", "", "$$", "a+b", "$$", "", "$$", "c+d", "$$", "",
    "1. First", "", "   ```ts", "   const a = 1;", "   const b = 2;", "   ```", "", "2. Second",
  ].join("\n");
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 42,
    state: transportState({ messages: [userMessage("u", 1, "copy"), assistantMessage("a", 1, [{ type: "text", text: source, finalReply: true }])], activity: activity(1, "completed") }),
  } });
  await page.goto("/sessions/42");
  const reply = page.locator('[data-role="assistant"]');
  await expect(reply.locator(".katex")).toHaveCount(2);
  await expect(reply.locator("pre > code")).toContainText("const b = 2;");
  await reply.getByText("Before formulas.").click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制回复", exact: true }).click();
  const copied = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read();
    return { html: await (await item.getType("text/html")).text(), text: await (await item.getType("text/plain")).text() };
  });
  expect(copied.text.match(/a\+b/g)).toHaveLength(1);
  expect(copied.text.match(/c\+d/g)).toHaveLength(1);
  expect(copied.text).toContain("const a = 1;\nconst b = 2;");
  expect(copied.html.match(/<math/g)).toHaveLength(2);
  expect(copied.html).toContain("<ol");
  expect(copied.html).toContain("<pre");
});
