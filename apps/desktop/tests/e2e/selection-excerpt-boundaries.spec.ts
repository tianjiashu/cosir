import { expect, test } from "@playwright/test";
import { fromMarkdown } from "mdast-util-from-markdown";

/** Exercise real DOM Range traversal as well as the shared serializer. */
test("selection ranges preserve literal code and a bounded multi-block document", async ({ page }) => {
  await page.route("**/selection-test", route => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Selection</title>" }));
  await page.goto("/selection-test");
  const results = await page.evaluate(async () => {
    const modulePath = "/lib/text-selection/selection-excerpt.ts";
    const { selectionExcerpt } = await import(modulePath);
    const host = document.createElement("div");
    document.body.append(host);
    try {
      host.innerHTML = "<section><div></div></section><section><div></div></section>";
      const blocks = [...host.querySelectorAll("section > div")];
      blocks[0].textContent = "a".repeat(5000);
      blocks[1].textContent = "b".repeat(5000);
      const range = document.createRange();
      range.selectNodeContents(host);
      const multi = selectionExcerpt(range, blocks.map(element => ({ element, kind: "plain" })));

      host.innerHTML = '<div data-streamdown="code-block" data-language="ts"><pre><code><span>start</span><span>```</span><span># literal</span><span>end</span></code></pre></div>';
      const code = host.firstElementChild!;
      const lines = code.querySelectorAll("span");
      range.setStart(lines[0].firstChild!, 1);
      range.setEnd(lines[3].firstChild!, 2);
      const partial = selectionExcerpt(range, [{ element: code, kind: "markdown", source: undefined }]);

      range.selectNodeContents(code);
      const unfinished = selectionExcerpt(range, [{ element: code, kind: "markdown", source: "~~~js\nconsole.log(1)" }]);
      return { multi, partial, unfinished };
    } finally { host.remove(); }
  });
  expect(results.multi.length).toBeLessThanOrEqual(8000);
  expect(results.multi).toContain("已截断");
  const multi = fromMarkdown(`${results.multi}\n\nSENTINEL`).children;
  expect(multi.map(node => node.type)).toEqual(["code", "code", "paragraph"]);
  expect(multi[0]).toMatchObject({ value: "a".repeat(5000) });
  expect(fromMarkdown(`${results.partial}\n\nSENTINEL`).children).toMatchObject([
    { type: "code", lang: "ts", value: "tart\n```\n# literal\nen" },
    { type: "paragraph", children: [{ value: "SENTINEL" }] },
  ]);
  expect(fromMarkdown(`${results.unfinished}\n\nSENTINEL`).children).toMatchObject([
    { type: "code", value: "console.log(1)" },
    { type: "paragraph", children: [{ value: "SENTINEL" }] },
  ]);
});

import { API_ORIGIN } from "./e2e-env";
import { activity, assistantMessage, transportState, userMessage } from "../unit/transport-fixtures";

test("real reply selection closes a streaming fence and preserves supported embedded HTML", async ({ page, request }) => {
  await request.post(`${API_ORIGIN}/__test__/reset`);
  await request.post(`${API_ORIGIN}/__test__/seed-session`, { data: { sessionId: 42, title: "Selection semantics" } });
  const source = "Before\n\n<div><strong>HTML bold</strong></div>\n\n```js\nconst value = 1";
  await request.post(`${API_ORIGIN}/__test__/seed-state`, { data: { sessionId: 42,
    state: transportState({ messages: [userMessage("u", 1, "select"), assistantMessage("a", 1, [{ type: "text", text: source, finalReply: true }])], activity: activity(1, "completed") }),
  } });
  await page.goto("/sessions/42");
  const reply = page.locator('[data-role="assistant"]');
  await expect(reply.locator('strong, [data-streamdown="strong"]')).toHaveText("HTML bold");
  await expect(reply.locator("pre > code")).toContainText("const value = 1");
  const excerpts = await reply.evaluate(async root => {
    const blockModule = "/lib/text-selection/excerpt-blocks.ts";
    const selectionModule = "/lib/text-selection/selection-excerpt.ts";
    const { excerptBlocksIn } = await import(blockModule);
    const { selectionExcerpt } = await import(selectionModule);
    const blocks = excerptBlocksIn(root);
    const range = document.createRange();
    range.selectNodeContents(root);
    return { source: blocks.map((block: { source?: string }) => block.source).join("\n\n"), excerpt: selectionExcerpt(range, blocks) };
  });
  expect(excerpts.source).toContain("<strong>HTML bold</strong>");
  expect(excerpts.excerpt).toContain("<strong>HTML bold</strong>");
  const nodes = fromMarkdown(`${excerpts.excerpt}\n\nSENTINEL`).children;
  expect(nodes.some(node => node.type === "html" && node.value.includes("<strong>HTML bold</strong>"))).toBe(true);
  expect(nodes.at(-2)).toMatchObject({ type: "code", value: "const value = 1" });
  expect(nodes.at(-1)).toMatchObject({ type: "paragraph", children: [{ value: "SENTINEL" }] });
});
