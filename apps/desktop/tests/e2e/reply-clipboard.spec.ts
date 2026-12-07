import { test, expect } from "@playwright/test";
import { appKeys } from "./app-keys";
import { API_ORIGIN } from "./e2e-env";
import { activity, assistantMessage, transportState, userMessage } from "../unit/transport-fixtures";

test("copying a multiline reply code block preserves line breaks in clipboard HTML", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "Code copy" } });
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: {
    sessionId: 42,
    state: transportState({ messages: [userMessage("u", 1, "copy code"), assistantMessage("a", 1, [{ type: "text", text: "```text\nfoo\nbar\n```", finalReply: true }])], activity: activity(1, "completed") }),
  } });
  await page.goto("/sessions/42");
  const reply = page.locator('[data-role="assistant"]');
  const code = reply.locator('[data-streamdown="code-block"] pre > code');
  await expect(code).toContainText("foo");
  await code.click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制回复", exact: true }).click();
  const copied = await page.evaluate(async () => {
    const [entry] = await navigator.clipboard.read();
    return { html: await (await entry.getType("text/html")).text(), text: await (await entry.getType("text/plain")).text() };
  });
  const receiver = await context.newPage();
  const receiverUrl = new URL('/review-paste', page.url()).href;
  await receiver.route(receiverUrl, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="paste" contenteditable="true" style="min-height:100px"></div>' }));
  await receiver.goto(receiverUrl);
  await receiver.locator('#paste').focus();
  await receiver.keyboard.press((await appKeys(page)).editing("mod+v"));
  const pastedText = await receiver.locator('#paste').innerText();
  expect(copied.text).toContain('foo\nbar');
  expect(pastedText).toContain('foo\nbar');
});

test("copy preserves semantic prose, formulas and diagram source in an isolated editor", async ({ page, request, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "Semantics" } });
  const source = ["Before **bold** and [link](https://example.com).", "", "## Heading", "", "- One", "- Two", "", "| A | B |", "|---|---|", "| C | D |", "", "$$", "x^2+y^2=z^2", "$$", "", "```mermaid", "flowchart LR", "A[Alpha] --> B[Beta]", "```", "", "After graph."].join("\n");
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 42,
    state: transportState({ messages: [userMessage("u", 1, "copy"), assistantMessage("a", 1, [{ type: "text", text: source, finalReply: true }])], activity: activity(1, "completed") }),
  } });
  await page.goto("/sessions/42");
  const reply = page.locator('[data-role="assistant"]');
  await expect(reply.locator('[data-streamdown="mermaid"] [role="img"] > svg')).toBeVisible({ timeout: 20000 });
  await expect(reply.locator(".katex").first()).toBeVisible();
  await reply.getByText("Before").click({ button: "right" });
  await page.getByRole("menuitem", { name: "复制回复", exact: true }).click();
  const copied = await page.evaluate(async () => { const [entry] = await navigator.clipboard.read(); return { html: await (await entry.getType("text/html")).text(), text: await (await entry.getType("text/plain")).text() }; });
  const receiver = await context.newPage();
  await receiver.route("**/isolated-receiver", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="paste" contenteditable="true"></div>' }));
  await receiver.goto(new URL("/isolated-receiver", page.url()).href);
  await receiver.locator("#paste").focus();
  await receiver.keyboard.press((await appKeys(page)).editing("mod+v"));
  const pasted = await receiver.locator("#paste").evaluate(root => ({ html: root.innerHTML, text: (root as HTMLElement).innerText, svg: root.querySelectorAll("svg").length, mathML: root.querySelectorAll("math").length, katex: root.querySelectorAll(".katex").length }));
  expect(copied.text).toContain("x^2+y^2=z^2");
  expect(copied.html).not.toContain("content-visibility");
  await expect(receiver.locator("#paste strong")).toHaveText("bold");
  await expect(receiver.locator("#paste h2")).toHaveText("Heading");
  await expect(receiver.locator("#paste li")).toHaveCount(2);
  await expect(receiver.locator("#paste table")).toHaveCount(1);
  await expect(receiver.locator("#paste a")).toHaveAttribute("href", "https://example.com/");
  expect.soft(copied.text).toContain("Alpha");
  expect.soft(pasted.text).toContain("Alpha");
  expect(pasted.mathML).toBe(1);
});
