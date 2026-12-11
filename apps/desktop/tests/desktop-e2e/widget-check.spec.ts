import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { inflateSync } from "node:zlib";

import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";

import type { WidgetCheck } from "@/electron/main/widgets/widget-check";
import { WIDGET_WIDTH } from "@/electron/shared/widget";

/**
 * 卡片试画在真实 Electron 里的行为：构建产物、`app://` 来源、生产的出站规则，全程没有可见窗口。画坏的要报得出来，
 * 截图必须等于用户看到的。需要先 `npm run build`。
 */

const widgetHarnessBundle = path.resolve(__dirname, "..", "..", "..", "..", "target", "electron-widget-harness", "main.cjs");
let app: ElectronApplication;

type Outcome = { check?: WidgetCheck; code?: string; message?: string; ms: number };

/** 按后端发来的信封调用；失败交回错误码。 */
async function draw(code: string, timeoutMs = 20_000): Promise<Outcome> {
  return app.evaluate(async (_electron, params) => {
    const { widgetHarness } = globalThis as unknown as { widgetHarness: { callTool: (params: unknown) => Promise<WidgetCheck> } };
    const startedAt = Date.now();
    try {
      return { check: await widgetHarness.callTool(params), ms: Date.now() - startedAt };
    } catch (error) {
      return { code: (error as { code?: string }).code, message: (error as Error).message, ms: Date.now() - startedAt };
    }
  }, { name: "show_widget", session_id: 7, arguments: { title: "t", widget_code: code }, context: {}, timeout_ms: timeoutMs });
}

const windows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

/** 极小的 PNG 读取：只认 Chromium 截图的 8 位 RGB / RGBA、非隔行，够取几个像素。 */
function png(image: string): { width: number; height: number; at: (x: number, y: number) => [number, number, number] } {
  const data = Buffer.from(image.split(",")[1], "base64");
  const width = data.readUInt32BE(16), height = data.readUInt32BE(20), channels = data[25] === 6 ? 4 : 3;
  const chunks: Buffer[] = [];
  for (let at = 8; at < data.length; at += data.readUInt32BE(at) + 12) {
    if (data.toString("latin1", at + 4, at + 8) === "IDAT") chunks.push(data.subarray(at + 8, at + 8 + data.readUInt32BE(at)));
  }
  const raw = inflateSync(Buffer.concat(chunks)), stride = width * channels, pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y ? pixels[(y - 1) * stride + x] : 0;
      const corner = x >= channels && y ? pixels[(y - 1) * stride + x - channels] : 0;
      const estimate = left + up - corner;
      const [a, b, c] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - corner)];
      const paeth = a <= b && a <= c ? left : b <= c ? up : corner;
      pixels[y * stride + x] = raw[y * (stride + 1) + 1 + x] + [0, left, up, (left + up) >> 1, paeth][filter];
    }
  }
  return { width, height, at: (x, y) => [0, 1, 2].map((channel) => pixels[y * stride + x * channels + channel]) as [number, number, number] };
}

test.beforeAll(async () => {
  app = await electron.launch({ args: [widgetHarnessBundle], env: process.env as Record<string, string> });
  await expect.poll(() => app.evaluate(() => "widgetHarness" in globalThis)).toBe(true);
});
test.afterAll(() => app.close());

test("画得出来的卡片带回高度与两倍像素的截图，用完不留窗口", async () => {
  const { check } = await draw(`<div style="height:120px;background:rgb(200, 30, 40)"></div>`);
  expect(check).toMatchObject({ ok: true, blank: false, errors: [], width: WIDGET_WIDTH, height: 120 });
  const image = png(check!.image!);
  expect([image.width, image.height]).toEqual([WIDGET_WIDTH * 2, 240]);
  expect(image.at(10, 10)).toEqual([200, 30, 40]);
  expect(await windows()).toBe(0);
});

for (const [name, code, expected] of [
  ["脚本报错", `<p>标题</p><script>undefined.map(String)</script>`, /Cannot read properties of undefined/],
  ["语法错误", `<p>标题</p><script>const = 1;</script>`, /Unexpected token/],
  ["晚一点才报的错", `<p>x</p><script>setTimeout(() => { throw new Error("late") }, 200)</script>`, /late/],
  ["加载清单外的脚本", `<p>x</p><script src="https://evil.example/a.js"></script>`, /evil\.example/],
  ["自己发请求", `<p>x</p><script>fetch("https://cdnjs.cloudflare.com/")</script>`, /Content Security Policy/],
] as const) {
  test(`${name}报得出来`, async () => {
    const { check } = await draw(code);
    expect(check?.ok).toBe(false);
    expect(check?.errors.map((error) => error.message).join("\n")).toMatch(expected);
  });
}

test("什么都没画出来算空白，没有截图", async () => {
  const { check } = await draw(`<div style="display:none">x</div>`);
  expect(check).toMatchObject({ ok: false, blank: true, image: null });
});

// 目的：脚本永远不停时到点就结束，不拖住后端，也不留下烧 CPU 的窗口；下一张照常能画。
test("死循环到点结束，窗口被销毁，下一张不受影响", async () => {
  const stuck = await draw(`<p>x</p><script>while (true) {}</script>`, 3_000);
  expect(stuck.code).toBe("DEADLINE_EXCEEDED");
  expect(stuck.ms).toBeLessThan(6_000);
  expect(await windows()).toBe(0);
  expect((await draw(`<p>还能画</p>`)).check?.ok).toBe(true);
});

// 目的：截图是用户会看到的样子；潜在缺陷：把超出宽度、其实被裁掉的内容也画进图里，模型核对时以为没问题。
test("超出宽度的内容在截图里同样被裁掉", async () => {
  const { check } = await draw(`<div style="width:1400px;height:40px;background:rgb(0, 0, 255)"></div>`);
  expect(check?.ok).toBe(true);
  const image = png(check!.image!);
  expect(image.width).toBe(WIDGET_WIDTH * 2);
  expect(image.at(image.width - 1, 5)).toEqual([0, 0, 255]);
});

test("主题跟随应用的深浅色，颜色是图表库认得的写法", async () => {
  const code = `<div id="a" style="height:40px;background:var(--color-surface-muted)"></div><script>
    const value = getComputedStyle(document.documentElement).getPropertyValue("--color-accent").trim();
    if (!/^rgb/.test(value)) throw new Error("accent is " + value);
  </script>`;
  const shade = async (theme: "light" | "dark") => {
    await app.evaluate((_electron, source) => { (globalThis as unknown as { widgetHarness: { nativeTheme: Electron.NativeTheme } }).widgetHarness.nativeTheme.themeSource = source; }, theme);
    const { check } = await draw(code);
    expect(check?.errors).toEqual([]);
    return png(check!.image!).at(10, 10)[0];
  };
  expect(await shade("light")).toBeGreaterThan(200);
  expect(await shade("dark")).toBeLessThan(80);
});

test("靠动画帧绘制的内容画到最后一帧", async () => {
  const { check } = await draw(`<div id="a" style="width:0;height:40px;background:rgb(0, 128, 0)"></div><script>
    let frames = 0; (function step() { a.style.width = Math.min(700, ++frames * 100) + "px"; if (frames < 7) requestAnimationFrame(step); })();
  </script>`);
  expect(png(check!.image!).at(1_390, 20)).toEqual([0, 128, 0]);
});

// 目的：卡片里的脚本碰不到本机服务；潜在缺陷：改一下 location 就能对用户正在跑的开发服务发出请求。
test("卡片不能请求或跳转到本机服务", async () => {
  const hits: string[] = [];
  const server = http.createServer((request, response) => { hits.push(request.url ?? ""); response.end("ok"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await draw(`<p>x</p><img src="${origin}/img"><script>fetch("${origin}/fetch").catch(() => {}); location.href = "${origin}/nav";</script>`);
    await draw(`<p>x</p><iframe src="${origin}/frame"></iframe><a id="l" href="${origin}/link">l</a><script>l.click(); window.open("${origin}/open")</script>`);
    expect(hits).toEqual([]);
  } finally {
    server.close();
  }
});

test("公共图表库加载得到", async () => {
  test.skip(!process.env.COSIR_E2E_NETWORK, "需要外网：设 COSIR_E2E_NETWORK=1 运行");
  const { check } = await draw(`<div style="height:180px;position:relative"><canvas id="c"></canvas></div>
    <script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js"></script>
    <script>new Chart(c, { type: "bar", data: { labels: ["一", "二"], datasets: [{ data: [3, 7], backgroundColor: getComputedStyle(document.documentElement).getPropertyValue("--chart-1").trim() }] }, options: { maintainAspectRatio: false, animation: false } })</script>`);
  expect(check).toMatchObject({ ok: true, height: 180 });
});
