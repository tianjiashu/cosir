import { expect, type Locator, type Page } from "@playwright/test";

/**
 * 用真实鼠标从 `from` 的第一个字拖到 `to` 的最后一个字（两段文字都在 `scope` 里，按文本节点查找）。
 *
 * 选区交互必须用真实输入测：拖选结束时浏览器还会补一个 click，脚本直接 addRange 不会有它——浮条曾因此一出现
 * 就被当成「点到外面」关掉，而用合成事件的测试照样通过。
 */
export async function dragSelect(page: Page, scope: Locator, from: string, to: string) {
  const points = await scope.evaluate((root, [from, to]) => {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node as Text);
    const locate = (text: string, edge: "start" | "end") => {
      const node = nodes.find((candidate) => candidate.data.includes(text));
      if (!node) throw new Error(`找不到文字：${text}`);
      const index = node.data.indexOf(text) + (edge === "start" ? 0 : text.length - 1);
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      return range;
    };
    const first = locate(from, "start");
    const last = locate(to, "end");
    // 只滚一次（滚到起点），再一起量两端：量完一端再滚会让另一端的坐标作废。
    first.startContainer.parentElement!.scrollIntoView({ block: "center" });
    const point = (range: Range, edge: "start" | "end") => {
      const box = range.getBoundingClientRect();
      return { x: edge === "start" ? box.left + 1 : box.right - 1, y: box.top + box.height / 2 };
    };
    return { start: point(first, "start"), end: point(last, "end") };
  }, [from, to] as const);
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 8 });
  await page.mouse.up();
}

/** 用真实鼠标从 `element` 的第一个字拖到最后一个字（如代码块的一行：高亮后一行拆成多个词元节点）。 */
export async function dragSelectElement(page: Page, element: Locator) {
  await element.scrollIntoViewIfNeeded();
  const points = await element.evaluate((root) => {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) if ((node as Text).data.trim()) nodes.push(node as Text);
    const box = (node: Text, index: number) => {
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + 1);
      return range.getBoundingClientRect();
    };
    const first = nodes[0]!;
    const last = nodes.at(-1)!;
    const start = box(first, first.data.search(/\S/));
    const end = box(last, last.data.trimEnd().length - 1);
    return { start: { x: start.left + 1, y: start.top + start.height / 2 }, end: { x: end.right - 1, y: end.top + end.height / 2 } };
  });
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 8 });
  await page.mouse.up();
}

/**
 * 真人点击从按下到松开的时间。对着选区做动作（浮条、右键菜单）一律 `click({ delay: PRESS_MS })`：浏览器在按下时就可能清掉
 * 选区，而 Playwright 默认按下即松开，动作抢在选区消失的通知之前执行——右键菜单曾因此在测试里全绿、真人每次都点不动。
 */
export const PRESS_MS = 90;

/** 选中文字后的批注框：浮条、右键菜单与 ⌘L 的「摘录」都打开它。 */
export const annotationBox = (page: Page) => page.locator('[data-slot="quote-annotation"]').getByLabel("写批注");

/** 批注框已打开：光标就在里面，写上批注（可空）、回车加进输入框。 */
export async function submitAnnotation(page: Page, note = "") {
  await expect(annotationBox(page)).toBeFocused();
  if (note) await page.keyboard.insertText(note);
  await page.keyboard.press("Enter");
  await expect(annotationBox(page)).toHaveCount(0);
}

/** 点浮条的「摘录」，连同批注（可空）加进输入框。 */
export async function quoteSelection(page: Page, note = "") {
  await page.locator('[data-slot="selection-toolbar"]').getByRole("button", { name: "摘录", exact: true }).click({ delay: PRESS_MS });
  await submitAnnotation(page, note);
}

export type SentQuote = { text: string; note?: string; source?: string };
const ENTITIES: [string, string][] = [["&#126;", "~"], ["&#96;", "`"], ["&#9;", "\t"], ["&#13;", "\r"], ["&#10;", "\n"], ["&quot;", '"'], ["&gt;", ">"], ["&lt;", "<"], ["&amp;", "&"]];
const unescape = (value: string) => ENTITIES.reduce((text, [entity, raw]) => text.replaceAll(entity, raw), value);

/** 点发送，从请求正文里读出摘录胶囊与其余正文（摘录的事实就是正文里的胶囊）。 */
export async function sendQuotes(page: Page): Promise<{ quotes: SentQuote[]; rest: string }> {
  const request = page.waitForRequest((req) => /\/sessions\/\d+\/messages$/.test(req.url()) && req.method() === "POST");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  const text = ((await request).postDataJSON() as { message: { parts: { text: string }[] } }).message.parts[0]!.text;
  const quotes = [...text.matchAll(/<quote ([^>]*?) \/>/g)].map((match) =>
    Object.fromEntries([...match[1]!.matchAll(/([a-z]+)="([^"]*)"/g)].map(([, key, value]) => [key, unescape(value!)])) as SentQuote);
  return { quotes, rest: text.replace(/<quote [^>]*? \/>\n?/g, "") };
}
