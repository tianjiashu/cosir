import dgram from "node:dgram";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";

import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";

import type { WidgetCheck } from "@/electron/main/widgets/widget-check";

/**
 * 卡片试画的对抗用例，起法与 `widget-check.spec.ts` 相同（隐藏的真实 Electron，需要先 `vite build`）。
 */

const widgetHarnessBundle = path.resolve(__dirname, "..", "..", "..", "..", "target", "electron-widget-harness", "main.cjs");
let app: ElectronApplication;

type Outcome = { check?: WidgetCheck; code?: string; message?: string; ms: number };

async function launch(): Promise<ElectronApplication> {
  const launched = await electron.launch({ args: [widgetHarnessBundle], env: process.env as Record<string, string> });
  await expect.poll(() => launched.evaluate(() => "widgetHarness" in globalThis)).toBe(true);
  return launched;
}

async function draw(code: string, timeoutMs = 20_000, target = app): Promise<Outcome> {
  return target.evaluate(async (_electron, params) => {
    const { widgetHarness } = globalThis as unknown as { widgetHarness: { callTool: (params: unknown) => Promise<WidgetCheck> } };
    const startedAt = Date.now();
    try {
      return { check: await widgetHarness.callTool(params), ms: Date.now() - startedAt };
    } catch (error) {
      return { code: (error as { code?: string }).code, message: (error as Error).message, ms: Date.now() - startedAt };
    }
  }, { name: "show_widget", session_id: 7, arguments: { title: "t", widget_code: code }, context: {}, timeout_ms: timeoutMs });
}

const windows = (target = app) => target.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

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

test.beforeAll(async () => { app = await launch(); });
test.afterAll(() => app.close());

// 目的：卡片发不出任何请求；潜在缺陷：WebRTC 不归 `connect-src` 管，也不经过会话的请求策略，卡片能向任意主机发 UDP，
// 包里的用户名由脚本定，等于把内容带出去。
test("卡片不能经 WebRTC 把数据发出去", async () => {
  const address = Object.values(os.networkInterfaces()).flat().find((entry) => entry?.family === "IPv4" && !entry.internal)?.address;
  test.skip(!address, "本机没有可用的网卡地址");
  const packets: string[] = [];
  const socket = dgram.createSocket("udp4").on("message", (message) => packets.push(message.toString("latin1")));
  await new Promise<void>((resolve) => socket.bind(0, "0.0.0.0", resolve));
  try {
    await draw(`<p>x</p><script>(async () => {
      const peer = new RTCPeerConnection(); peer.createDataChannel("x");
      await peer.setLocalDescription(await peer.createOffer());
      const answer = ["v=0", "o=- 1 1 IN IP4 127.0.0.1", "s=-", "t=0 0", "a=group:BUNDLE 0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "c=IN IP4 0.0.0.0", "a=mid:0",
        "a=ice-ufrag:PRIVATEDATA", "a=ice-pwd:0123456789012345678901234", "a=fingerprint:sha-256 " + Array(32).fill("AA").join(":"), "a=setup:active", "a=sctp-port:5000",
        "a=candidate:1 1 udp 2113937151 ${address} ${socket.address().port} typ host", ""].join("\\r\\n");
      await peer.setRemoteDescription({ type: "answer", sdp: answer });
    })()</script>`);
    expect(packets.filter((packet) => packet.includes("PRIVATEDATA"))).toEqual([]);
  } finally {
    socket.close();
  }
});

// 目的：换掉自己页面的卡片判画坏，并说清原因；潜在缺陷：重新加载与跳到空白页不触发 `will-frame-navigate`、拦不住，卡片与
// 宿主断开后试画干等到点，模型被告知「脚本可能停不下来」。
for (const [name, script] of [["重新加载自己", "location.reload()"], ["跳到空白页", `location.href = "about:blank"`]] as const) {
  test(`卡片${name}时马上报出原因`, async () => {
    const { check, code } = await draw(`<p>内容</p><script>${script}</script>`, 5_000);
    expect(code).toBeUndefined();
    expect(check?.ok).toBe(false);
    expect(check?.errors[0].message).toContain("reloaded or left its own page");
  });
}

// 目的：各种换页办法都到不了本机服务，也换不出一张没有安全策略的页面；潜在缺陷：`data:`、`blob:`、`meta refresh` 绕过拦截。
test("卡片换不到别的页面，换出来的页面也请求不了本机服务", async () => {
  const hits: string[] = [];
  const server = http.createServer((request, response) => { hits.push(request.url ?? ""); response.end("ok"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const page = JSON.stringify(`<img src="${origin}/inner"><script>fetch("${origin}/fetch").catch(() => {})</script>`).replace(/<\//g, "<\\/");
  try {
    await Promise.all([
      `<p>x</p><meta http-equiv="refresh" content="0;url=${origin}/refresh">`,
      `<p>x</p><script>location.href = "data:text/html," + encodeURIComponent(${page})</script>`,
      `<p>x</p><script>location.href = URL.createObjectURL(new Blob([${page}], { type: "text/html" }))</script>`,
      `<p>x</p><script>document.open(); document.write(${page}); document.close()</script>`,
      `<p>x</p><script>const inner = document.createElement("iframe"); document.body.append(inner); inner.contentWindow.location = "${origin}/nested"; const other = document.createElement("iframe"); other.srcdoc = ${page}; document.body.append(other)</script>`,
      `<p>x</p><form id="f" method="post" action="${origin}/form"></form><script>f.submit()</script>`,
      `<p>x</p><link rel="preconnect" href="${origin}"><link rel="modulepreload" href="${origin}/module"><object data="${origin}/object"></object><embed src="${origin}/embed"><video src="${origin}/video"></video>`,
    ].map((code) => draw(code, 5_000)));
    expect(hits).toEqual([]);
  } finally {
    server.close();
  }
});

test.describe("公共库加载慢", () => {
  let offline: ElectronApplication;
  /** 公共库由测试应答，每个都晚 1.5 秒（第一次打开、网络一般时很常见）；生产的出站规则照常在前面生效。 */
  test.beforeAll(async () => {
    offline = await launch();
    await offline.evaluate(({ session }) => {
      session.defaultSession.protocol.handle("https", async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const reply = (body: string, type: string, status = 200) => new Response(body, { status, headers: { "access-control-allow-origin": "*", "content-type": type } });
        if (request.url.endsWith("missing.svg")) return reply("", "text/plain", 404);
        if (request.url.endsWith(".svg")) return reply(`<svg xmlns="http://www.w3.org/2000/svg" width="720" height="100"><rect width="720" height="100" fill="rgb(0,0,255)"/></svg>`, "image/svg+xml");
        if (request.url.endsWith(".css")) return reply("#a{background:rgb(0,0,255)}", "text/css");
        return reply(`export const draw = () => { document.getElementById("a").style.background = "rgb(0,0,255)"; };`, "text/javascript");
      });
    });
  });
  test.afterAll(() => offline.close());

  // 目的：截图是用户会看到的样子；潜在缺陷：只等带 `src` 的普通脚本，别的资源脚本跑完 0.6 秒后还没到就截图，照样判成功，
  // 模型核对的是一张缺图、没样式或图表没画出来的画面。
  for (const [name, code] of [
    ["图片", `<img src="https://cdn.jsdelivr.net/npm/x@1/a.svg" width="720" height="100" style="display:block">`],
    ["样式表", `<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/x@1/a.css"><div id="a" style="height:100px">图</div>`],
    ["模块脚本", `<div id="a" style="height:100px">图</div><script type="module">import { draw } from "https://esm.sh/x@1"; draw();</script>`],
  ] as const) {
    test(`${name}到了才截图`, async () => {
      const { check } = await draw(code, 20_000, offline);
      expect(check?.errors).toEqual([]);
      expect(png(check!.image!).at(1_400, 100)).toEqual([0, 0, 255]);
    });
  }

  // 目的：加载不到的资源要报给模型；潜在缺陷：同上，失败来得晚就当没有错误，用户打开却看到「卡片没能加载」。
  test("图片晚一点才失败也报得出来", async () => {
    const { check } = await draw(`<p>标题</p><img src="https://cdn.jsdelivr.net/npm/x@1/missing.svg" width="720" height="100">`, 20_000, offline);
    expect(check?.ok).toBe(false);
  });
});

// 目的：画完的高度就是用户会看到的高度；潜在缺陷：内容高度跟着框长、框又跟着内容长，试画随手取了半路上的一个数，判成功。
test("停不下来长高的卡片不算画成功", async () => {
  const { check } = await draw(`<div style="min-height:100vh">图</div><p>说明</p>`);
  expect(check?.ok).toBe(false);
});

// 目的：沙箱里对话框不弹、立即返回；潜在缺陷：对话框卡住离屏窗口，或循环确认拖住后端。
test("脚本弹对话框不卡住试画，反复确认的死循环到点结束", async () => {
  expect((await draw(`<p>x</p><script>alert(1); prompt("p"); print()</script>`)).check).toMatchObject({ ok: true, errors: [] });
  const stuck = await draw(`<p>x</p><script>while (!confirm("继续？")) {}</script>`, 2_000);
  expect(stuck.code).toBe("DEADLINE_EXCEEDED");
  expect(await windows()).toBe(0);
});

// 目的：几张一起画互不串、互不拖累；潜在缺陷：截图截到别的窗口，或一张卡住、其余跟着超时。
test("几张同时试画各得各的结果，其中一张停不下来也不影响其余", async () => {
  const shades = [40, 90, 140, 190];
  const [stuck, ...rest] = await Promise.all([
    draw(`<p>x</p><script>while (true) {}</script>`, 6_000),
    ...shades.map((shade) => draw(`<div style="height:${shade}px;background:rgb(${shade}, 0, 0)"></div>`)),
  ]);
  expect(stuck.code).toBe("DEADLINE_EXCEEDED");
  rest.forEach(({ check }, index) => {
    expect(check).toMatchObject({ ok: true, height: shades[index] });
    expect(png(check!.image!).at(10, 10)).toEqual([shades[index], 0, 0]);
  });
  expect(await windows()).toBe(0);
});

// 目的：不管停在哪一步都关窗；潜在缺陷：页面还没加载完、正在截图时中止，窗口留在后台。取消与到点走同一个中止信号。
test("在任意一步被中止都不留窗口", async () => {
  for (const timeout of [1, 30, 150, 400, 650, 800]) {
    await draw(`<p>x</p>`, timeout);
    expect(await windows()).toBe(0);
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await windows()).toBe(0);
  expect((await draw(`<p>还能画</p>`)).check?.ok).toBe(true);
});

/** 等试画窗口里的卡片框跑在自己的进程里，再让 `target` 那个进程崩溃。 */
const crash = (target: "page" | "widget") => app.evaluate(async ({ BrowserWindow }, which) => {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const contents = BrowserWindow.getAllWindows()[0]?.webContents;
    const widget = contents?.mainFrame.framesInSubtree[1];
    if (contents && widget && widget.osProcessId !== contents.mainFrame.osProcessId) {
      if (which === "page") contents.forcefullyCrashRenderer();
      else process.kill(widget.osProcessId, "SIGKILL");
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
}, target);

test("试画页面崩溃时马上报错，不留窗口", async () => {
  const pending = draw(`<p>x</p>`, 10_000);
  expect(await crash("page")).toBe(true);
  const { check, ms } = await pending;
  expect(check?.errors[0].message).toContain("crashed");
  expect(ms).toBeLessThan(5_000);
  expect(await windows()).toBe(0);
});

// 目的：卡片自己把进程弄崩（多半是吃光内存）时说清楚原因；潜在缺陷：卡片框在单独的进程里，它崩了主页面不崩，
// 没人知道，用户干等到点，模型被告知「脚本可能停不下来」。
test("卡片自己的进程崩溃时马上报错，不等到点", async () => {
  const pending = draw(`<p>x</p>`, 6_000);
  expect(await crash("widget")).toBe(true);
  const { check, ms } = await pending;
  expect(check?.errors[0].message).toContain("crashed");
  expect(ms).toBeLessThan(4_000);
});

test("试画页面打不开时马上报错，不留窗口", async () => {
  const other = await launch();
  try {
    await other.evaluate(({ session }) => { session.defaultSession.protocol.unhandle("app"); });
    const { message, ms } = await draw(`<p>x</p>`, 10_000, other);
    expect(message).toMatch(/widget-check\.html/);
    expect(ms).toBeLessThan(5_000);
    expect(await windows(other)).toBe(0);
  } finally {
    await other.close();
  }
});

// 目的：用户点到死循环时只有卡片卡住；潜在缺陷：卡片框与应用界面同一个进程，整个应用跟着没有响应。
test("卡片里的死循环卡不住外面的页面", async () => {
  const answer = await app.evaluate(async ({ BrowserWindow }) => {
    const window = new BrowserWindow({ show: false, focusable: false, skipTaskbar: true, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
    try {
      await window.loadURL("app://cosir/widget-check.html");
      const request = { code: `<p>x</p><script>setTimeout(() => { while (true) {} }, 1000)</script>`, width: 720, dark: false };
      // 画好才算开始：入口对不上时这里就失败，不会在什么都没画的页面上「通过」。
      await window.webContents.executeJavaScript(`window.drawWidget(${JSON.stringify(request)})`);
      await new Promise((resolve) => setTimeout(resolve, 2_000));
      return await Promise.race([window.webContents.executeJavaScript("'alive'"), new Promise((resolve) => setTimeout(() => resolve("frozen"), 3_000))]);
    } finally {
      window.destroy();
    }
  });
  expect(answer).toBe("alive");
});
