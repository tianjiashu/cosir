import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { _electron as electron, expect, test, type ElectronApplication } from "@playwright/test";
import type { BrowserHost } from "@/electron/main/browser/browser-host";
import type { PageAction } from "@/electron/main/browser/params";
import type { BrowserNavigation } from "@/electron/shared/host-contract";
import { PRODUCTION_CHROMIUM_ENV } from "./desktop-app";

/** 与 `global-setup.mjs` 的打包位置一致。 */
const browserHarnessBundle = path.resolve(__dirname, "..", "..", "..", "..", "target", "electron-browser-harness", "main.cjs");

/**
 * 内置浏览器引擎在真实 Electron 里的行为（不经后端与链路）：快照、导航失败、JS 弹窗作答、非网页地址拦截、
 * 渲染进程崩溃恢复、标签归属与回收、UA、页面开出的标签（opener）、下载落盘、缩放显示下的点击。
 * 链路往返由 P3-1 的两端单测覆盖，工具由后端单测覆盖；用户在面板里选文件要点系统对话框，不在这里覆盖。
 * 注意：Playwright 接管每个网页时会开焦点模拟，后台标签缺了焦点模拟收不到合成点击这类问题在这里测不出
 * （由 browser-initialization 单测守住）。
 */

const PAGES: Record<string, string> = {
  "/form": `<title>Form</title><h1>Sign up</h1><p>Fill in the form.</p><label>Email <input name="email" value="a@b.c"></label><button disabled>Send</button><a href="/second">Next</a>`,
  "/second": `<title>Second</title><p>Second page</p>`,
  "/dialog": `<title>Dialog</title><script>setTimeout(() => { document.title = "answered:" + confirm("Continue?"); }, 0)</script>`,
  "/prompt": `<title>Prompt</title><script>setTimeout(() => { document.title = "name:" + prompt("Your name?", "x"); }, 0)</script>`,
  "/delete": `<title>Delete</title><button onclick="document.title = 'deleted:' + confirm('Delete it?')">Delete</button>`,
  "/opener": `<title>Opener</title><p id="s">waiting</p><button onclick="window.open('/child', 'login', 'width=400,height=300')">Sign in</button>
    <script>window.addEventListener("message", (e) => { document.title = "got:" + e.data; });</script>`,
  "/child": `<title>Child</title><script>setTimeout(() => { window.opener.postMessage("token-123", "*"); setTimeout(() => window.close(), 200); }, 200)</script>`,
  "/download": `<title>Download</title><a href="/report.csv" download>Export</a>`,
  "/popup-alert": `<title>Popup alert</title><button onclick="window.open('/alert-on-load')">Open</button>`,
  "/alert-on-load": `<title>Alerting</title><script>alert("Sign-in failed"); document.title = "after alert";</script>`,
  "/popup-confirm": `<title>Popup confirm</title><button onclick="window.open('/confirm-later')">Open</button>`,
  "/confirm-later": `<title>Confirm later</title><script>setTimeout(() => { document.title = "c:" + confirm("Allow?"); }, 300)</script>`,
  "/popup-download": `<title>Popup download</title><button onclick="window.open('/download-and-close')">Export</button>`,
  "/download-and-close": `<title>Exporting</title><script>location.href = "/report.csv"; setTimeout(() => window.close(), 300)</script>`,
  "/two-dialogs": `<title>Two</title><script>setTimeout(() => { alert("first"); document.title = "second:" + confirm("second?"); }, 0)</script>`,
  "/bounce": `<title>Bounce</title><script>location.replace("/responsive")</script>`,
  "/responsive": `<title>Responsive</title><meta name="viewport" content="width=device-width, initial-scale=1"><p>Hi</p>`,
  "/noisy": `<title>Noisy</title><script>
    console.log("hello log"); console.warn("careful now"); console.error("bad thing");
    setTimeout(() => { throw new Error("uncaught boom"); }, 0);
    fetch("/api/missing").catch(() => undefined);
  </script>`,
  "/clickable": `<title>Clickable</title><div style="cursor: pointer" onclick="document.title = 'card'"><span>Open card</span> <span style="cursor: pointer">details</span></div>
    <a href="/second?q=1">Next</a> <a href="https://example.com/x">External</a>`,
  "/addressing": `<title>Addressing</title><body style="margin: 0">
    <div style="width: 160px; height: 40px" onmouseenter="document.title = 'hovered'">Hover me</div>
    <div draggable="true" style="width: 120px; height: 40px" ondragstart="event.dataTransfer.setData('text', 'card')">Card A</div>
    <section style="width: 300px; height: 120px" ondragover="event.preventDefault()" ondrop="document.title = 'dropped ' + event.dataTransfer.getData('text')"><h2>Lane B</h2></section>
    <div style="height: 2000px"></div>
    <img alt="Logo" width="80" height="60" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='80' height='60'%3E%3Crect width='80' height='60' fill='red'/%3E%3C/svg%3E">
    <h2>Far heading</h2></body>`,
  "/reading": `<title>Reading</title><h1>Web browser</h1>
    <p>A <b>web browser</b>, see <a href="/second">Safari</a>.</p>
    <ul><li>First item</li><li>Second item</li></ul>
    <button onclick="document.getElementById('state').textContent = 'Done'">Mark</button> <span id="state">Todo</span>
    <div style="display: none">Hidden text</div>
    <iframe src="/frame-text" title="Frame"></iframe>
    <p>After frame</p>`,
  "/frame-text": `<p>Inside frame text</p>`,
  "/pointer": `<title>Pointer</title><body style="margin: 0">
    <div style="position: absolute; left: 0; top: 0; width: 400px; height: 200px"
      oncontextmenu="event.preventDefault(); document.title = 'menu ' + event.clientX + ',' + event.clientY"
      ondblclick="document.title = 'double ' + event.shiftKey">pad</div>
    <div draggable="true" style="position: absolute; left: 0; top: 300px; width: 100px; height: 40px"
      ondragstart="event.dataTransfer.setData('text', 'a')">Item A</div>
    <div style="position: absolute; left: 300px; top: 300px; width: 100px; height: 40px"
      ondragover="event.preventDefault()" ondrop="document.title = 'dropped ' + event.dataTransfer.getData('text')">Drop here</div></body>`,
  "/keys": `<title>Keys</title><input aria-label="Code" onkeyup="window.keys = (window.keys || 0) + 1; document.title = window.keys + ' ' + this.value">`,
  "/clear": `<title>Clear</title><input aria-label="Query" value="old"> <div contenteditable role="textbox" aria-label="Rich">old rich</div>
    <script>
      const kinds = [];
      addEventListener("beforeinput", (event) => kinds.push(event.inputType));
      addEventListener("input", () => { document.title = [document.querySelector("input").value, document.querySelector("[contenteditable]").textContent, kinds.join(",")].join("|"); });
    </script>`,
  "/wait-frames": `<title>Wait frames</title><p>Main ready</p><iframe src="/wait-frame-late" title="Late"></iframe><div id="host"></div>
    <script>document.getElementById("host").attachShadow({ mode: "open" }).innerHTML = "<p>Shadow ready</p>";</script>`,
  "/wait-frame-late": `<p id="state">Loading inside</p><script>setTimeout(() => { document.getElementById("state").textContent = "Frame ready"; }, 3000)</script>`,
  "/wait-words": `<title>Wait words</title><p>Done</p><a href="/Loading">Reload</a><button>Submit</button><button aria-label="Close">x</button><img alt="logo" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><p hidden>HiddenWord</p>`,
  "/frames": `<title>Frames</title><body style="margin: 0"><div style="height: 900px">Top of the page</div>
    <iframe src="/frame-same" title="Same"></iframe>
    <iframe id="cross" title="Cross" style="width: 400px; height: 200px"></iframe>
    <script>
      document.getElementById("cross").src = "http://localhost:" + location.port + "/frame-cross";
      addEventListener("message", (event) => { document.title = "got " + event.data; });
    </script></body>`,
  "/frame-same": `<button onclick="parent.document.title = 'same clicked'">In same</button>`,
  "/frame-cross": `<body style="margin: 20px"><input aria-label="Note"> <button onclick="parent.postMessage(document.querySelector('input').value, '*')">Send</button>
    <input type="file" aria-label="Attach" onchange="parent.postMessage('file ' + this.files[0].name, '*')"></body>`,
  "/viewport": `<title>Viewport</title><body style="margin:0">
    <header style="position:fixed;top:0;left:0;right:0;height:40px;background:#eee"><button>Fixed menu</button></header>
    ${Array.from({ length: 60 }, (_, i) => `<div style="height:60px;padding-top:40px"><button>Row ${i + 1}</button></div>`).join("")}
    <iframe src="/frame-same" title="Bottom frame"></iframe></body>`,
  "/counter": `<title>Counter</title><h1>Shop</h1>${Array.from({ length: 12 }, (_, i) => `<p>Item ${i + 1}</p>`).join("")}
    <button onclick="document.getElementById('n').textContent = Number(document.getElementById('n').textContent) + 1">Add</button>
    <span id="n">0</span> <a href="/clickable">Elsewhere</a>`,
  "/wide": `<title>Wide</title><body style="margin:0;width:980px"><button style="position:absolute;left:600px;top:300px;width:200px;height:100px" onclick="document.title = 'hit'">Far button</button></body>`,
  "/far": `<title>Far</title><button style="position: absolute; left: 1100px; top: 700px" onclick="document.title = 'far clicked'">Far</button>`,
  "/body-scroll": `<title>Body scroll</title>
    <style>html{height:100%;overflow:hidden}body{height:100%;margin:0;overflow-y:auto}</style>
    <div style="height:1200px"><button>Top</button></div><div style="height:1200px"><button>Bottom</button></div>`,
  "/height-only": `<title>Height only</title>
    <style>html,body{height:100%;margin:0}body{overflow-y:auto}</style>
    <div style="height:2400px"><button>Top</button></div>`,
  "/height-only-scroll": `<title>Height only scroll</title>
    <style>html,body{height:100%;margin:0}body{overflow-y:scroll}</style>
    <div style="height:2400px"><button>Top</button></div>`,
  "/escape": `<title>Escape</title><script>setTimeout(() => { location.href = "file:///etc/hosts"; }, 0)</script>`,
  "/ua": `<script>document.title = navigator.userAgent</script>`,
  "/act": `<title>Act</title>
    <form action="/done" method="get"><label>Query <input name="q"></label><button type="submit">Search</button></form>
    <label>Color <select name="color"><option value="r">Red</option><option value="b">Blue</option></select></label>
    <button onclick="setTimeout(() => { document.getElementById('out').textContent = 'loaded later'; }, 400)">Load</button>
    <p id="out"></p>
    <input type="file" aria-label="Upload">
    <a href="/second" target="_blank">Popup</a>
    <script>document.querySelector('select').addEventListener('change', (e) => { document.title = 'color:' + e.target.value; });</script>`,
  "/done": `<title>Done</title><p>Search finished</p>`,
  "/wide-table": `<title>Wide table</title><body style="margin:0">
    <div id="grid" style="width:600px;overflow-x:auto"><table style="width:3000px"><tr>${Array.from({ length: 30 }, (_, i) => `<td><button>Col ${i + 1}</button></td>`).join("")}</tr></table></div></body>`,
  "/locked": `<title>Locked</title><style>html,body{overflow-x:hidden;margin:0}</style><div style="width:3000px">wide</div>`,
  "/clicks": `<title>Clicks</title>
    <button id="b" onclick="window.c = (window.c || 0) + 1" ondblclick="window.d = (window.d || 0) + 1">Tap</button>
    <button id="once" onclick="window.orders = (window.orders || 0) + 1; this.disabled = true">Place order</button>
    <p id="para" style="font-size:20px">Alpha beta gamma.</p>`,
  "/chart": `<title>Chart</title><body style="margin:0;background:#fff">
    <div style="height:1000px"></div>
    <canvas id="c" width="400" height="300"></canvas>
    <div style="height:1000px"></div>
    <script>const g = document.getElementById("c").getContext("2d"); g.fillStyle = "#f00"; g.fillRect(0, 0, 200, 300); g.fillStyle = "#00f"; g.fillRect(200, 0, 200, 300);</script></body>`,
  "/api-calls": `<title>Calls</title><script>
    new EventSource("/sse");
    Promise.all([fetch("/api/save", { method: "POST" }), fetch("/api/bin"), fetch("/api/redirect"), fetch("/api/big")])
      .then((responses) => Promise.all(responses.map((r) => r.arrayBuffer()))).then(() => { document.title = "done"; });
  </script>`,
  "/save-fail": `<title>Save</title><script>
    fetch("/api/save", { method: "POST" }).then((r) => r.json()).then(() => { alert("保存失败"); document.title = "after alert"; });
  </script>`,
  "/rich": `<title>Rich</title>
    <button onmouseenter="document.getElementById('items').hidden = false">Menu</button>
    <div id="items" hidden><a href="#picked">Hidden item</a></div>
    <div style="height: 100px; overflow: auto"><div style="height: 150px"><button>Inside</button></div></div>
    <p id="loading">Loading</p>
    <script>
      setTimeout(() => document.getElementById("loading").remove(), 300);
      document.addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "k") document.title = "shortcut"; });
    </script>
    ${Array.from({ length: 800 }, (_, i) => `<a href="#i${i}">Item ${i}</a><br>`).join("")}`,
};

const roomy = { perSession: 5, total: 50 };

let server: http.Server;
let origin: string;
let app: ElectronApplication;

const LIMITS = { perSession: 2, total: 3 };
const DOWNLOAD_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "cosir-browser-downloads-"));
const context = (limits: { perSession: number; total: number }) => ({ limits, downloadDir: DOWNLOAD_DIR, displaySessionId: 1 });

test.beforeAll(async () => {
  server = http.createServer((request, response) => {
    if (request.url === "/report.csv") {
      response.writeHead(200, { "content-type": "text/csv", "content-disposition": "attachment; filename=report.csv" });
      response.end("a,b\n1,2\n");
      return;
    }
    if (request.url === "/moved") {
      response.writeHead(302, { location: "/responsive" });
      response.end();
      return;
    }
    if (request.url === "/api/save") {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "quota exceeded" }));
      return;
    }
    if (request.url === "/api/bin") {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      return;
    }
    if (request.url === "/api/redirect") {
      response.writeHead(302, { location: "/api/ok" });
      response.end();
      return;
    }
    if (request.url === "/api/big") {
      // 比宿主单条上限（256 KB）大、比渲染进程单条缓冲（1 MB）小：取得到，存的时候截断。
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ rows: "x".repeat(300 * 1024) }));
      return;
    }
    if (request.url === "/sse") {
      // 一条事件后结束；retry 很长，免得 EventSource 在测试期间反复重连。
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end("retry: 600000\ndata: hello\n\n");
      return;
    }
    if (request.url === "/api/ok") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
      return;
    }
    if (request.url === "/no-content") {
      response.writeHead(204);
      response.end();
      return;
    }
    const body = PAGES[(request.url ?? "").split("?")[0]];
    response.writeHead(body ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    response.end(body ?? "not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  app = await electron.launch({
    args: [browserHarnessBundle],
    env: { ...process.env, ...PRODUCTION_CHROMIUM_ENV, CODING_AGENT_DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "cosir-browser-e2e-")) } as Record<string, string>,
  });
  await expect.poll(() => app.evaluate(() => Boolean((globalThis as { browserHarness?: unknown }).browserHarness))).toBe(true);
});

test.afterAll(async () => {
  await app?.close();
  server?.close();
});

type Page = {
  tabId: string; url: string; title: string; snapshot: string; notes: string[]; otherTabs: string[];
  dialog: { id: number; type: string; message: string; defaultText: string } | null;
};
type Outcome = { ok: true; value: Page } | { ok: false; code: string; message: string };

/** 宿主内部形状的左键单击（`call` 直接调用 `BrowserHost`，不经线上适配）。 */
const clickOn = (ref: string): PageAction => ({ type: "click", target: { ref }, button: "left", clickCount: 1, repeat: 1, modifiers: [] });

/** 断言调用成功并取出页面结果。 */
function pageOf(outcome: Outcome): Page {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.code}: ${outcome.message}`);
  const value = outcome.value as Page & { observation?: Page | null; execution?: ActPage["execution"] };
  if ("observation" in value) {
    expect(value.observation).not.toBeNull();
    return { ...value, ...value.observation } as ActPage;
  }
  return value;
}

type HostMethod = "navigate" | "snapshot" | "act" | "screenshot" | "manageTabs";
/**
 * `call` 的请求就是宿主方法的请求类型（`context` 由 `call` 补上）：请求经 `app.evaluate` 序列化进 main 进程，
 * 不写成宿主的类型，宿主内部形状新增必填字段时漏改的用例就会静默按缺省执行（例如 `repeat` 缺了点零次）。
 */
type HostRequestOf<M extends HostMethod> = Parameters<BrowserHost[M]>[0];
/** `call` 替用例补上的字段：标签上下文，以及宿主请求里用例通常不关心的视图与「新开标签」。动作的形状不在此列，照宿主类型写全。 */
const CALL_DEFAULTS = { navigate: { newTab: false }, snapshot: { view: {} } } as const;
type Filled<M extends HostMethod> = Extract<keyof HostRequestOf<M>, "context" | keyof (typeof CALL_DEFAULTS)[M & keyof typeof CALL_DEFAULTS]>;
type HostRequest<M extends HostMethod> = Omit<HostRequestOf<M>, Filled<M>> & Partial<Pick<HostRequestOf<M>, Filled<M>>>;

/** 在 main 进程里调用 `BrowserHost` 的方法，把 `HostMethodError` 转成可序列化的结果。 */
function call<M extends HostMethod>(method: M, request: HostRequest<M>): Promise<Outcome> {
  const defaults = (CALL_DEFAULTS as Record<string, object>)[method] ?? {};
  return app.evaluate(async (_electron, { method, request, downloadDir, timeoutMs }) => {
    const { host } = (globalThis as unknown as { browserHarness: { host: Record<string, (...args: unknown[]) => Promise<unknown>> } }).browserHarness;
    try {
      // 每个请求都带标签上下文（宿主据此刷新上限）；用例没指定时给宽松的上限。
      const withContext = { context: { limits: { perSession: 5, total: 50 }, downloadDir, displaySessionId: 1 }, ...request };
      return { ok: true as const, value: await host[method](withContext, new AbortController().signal, timeoutMs) as unknown as Page };
    } catch (error) {
      const failure = error as { code?: string; message?: string };
      return { ok: false as const, code: failure.code ?? "UNKNOWN", message: failure.message ?? String(error) };
    }
  }, { method, request: { ...defaults, ...(request as object) }, downloadDir: DOWNLOAD_DIR, timeoutMs: CALL_TIMEOUT_MS });
}

/** 用例统一的调用时限：取后端给 browser_act 的时限，其余工具更短的时限由公用部分的单测覆盖。 */
const CALL_TIMEOUT_MS = 330_000;

type LinkOutcome = { ok: true; value: Record<string, unknown> } | { ok: false; code: string; message: string };

/** 后端照参数模型的 `model_dump()` 发送：每个字段都在，未填的为 null。这里按工具与动作类型补齐。 */
const WIRE_DEFAULTS: Record<string, Record<string, unknown>> = {
  browser_navigate: { url: null, action: null, tab: null, new_tab: false, viewport: null, color_scheme: null },
  browser_snapshot: { tab: null, format: "outline", scope: "page", find: null, from_line: null },
  browser_act: { tab: null },
  browser_logs: { since: null, level: null, failed_only: false, pattern: null, limit: 50, body: null, tab: null },
  browser_evaluate: { ref: null, tab: null },
  browser_screenshot: { tab: null, full_page: false, ref: null, region: null },
  browser_tabs: { tab: null },
};
const POINT_DEFAULTS = { ref: null, x: null, y: null };
const ACTION_DEFAULTS: Record<string, Record<string, unknown>> = {
  upload: { ref: null },
  type: { clear: false, submit: false, key_by_key: false },
  dialog: { text: null, id: null },
  click: { ...POINT_DEFAULTS, button: "left", click_count: 1, repeat: 1, modifiers: null },
  press: { modifiers: null, ref: null, repeat: 1 },
  scroll: { direction: null, ref: null },
  hover: POINT_DEFAULTS,
};

function wireArguments(tool: string, args: Record<string, unknown>): Record<string, unknown> {
  const filled = { ...WIRE_DEFAULTS[tool], ...args };
  if (Array.isArray(filled.actions)) {
    filled.actions = (filled.actions as Record<string, unknown>[]).map((action) => {
      const wire = { ...ACTION_DEFAULTS[action.type as string], ...action };
      if (action.type === "drag") Object.assign(wire, { start: { ...POINT_DEFAULTS, ...wire.start as object }, end: { ...POINT_DEFAULTS, ...wire.end as object } });
      return wire;
    });
  }
  if (filled.viewport && typeof filled.viewport === "object") filled.viewport = { mobile: false, ...filled.viewport };
  return filled;
}

/** 按后端发来的信封调用工具（经注册表、契约校验、时限与 `wire.ts`），覆盖链路两端的适配层。 */
function link(tool: string, sessionId: number, args: Record<string, unknown>): Promise<LinkOutcome> {
  return app.evaluate(async (_electron, request) => {
    const { callTool } = (globalThis as unknown as { browserHarness: { callTool: (params: unknown) => Promise<unknown> } }).browserHarness;
    try {
      return { ok: true as const, value: await callTool(request) as Record<string, unknown> };
    } catch (error) {
      const failure = error as { code?: string; message?: string };
      return { ok: false as const, code: failure.code ?? "UNKNOWN", message: failure.message ?? String(error) };
    }
  }, {
    name: tool, session_id: sessionId, arguments: wireArguments(tool, args), timeout_ms: CALL_TIMEOUT_MS,
    context: { limits: { per_session: 5, total: 50 }, download_dir: DOWNLOAD_DIR, display_session_id: sessionId },
  });
}

function valueOf(outcome: LinkOutcome): Record<string, unknown> {
  if (!outcome.ok) throw new Error(`expected success, got ${outcome.code}: ${outcome.message}`);
  return outcome.value;
}

/** 测页面内容的用例显式取 observation，同时保留 execution 供断言；未知/关闭由原生测试验收。 */
function observedValueOf(outcome: LinkOutcome): Record<string, unknown> {
  const value = valueOf(outcome);
  expect(value.observation).not.toBeNull();
  return { ...value, ...value.observation as Record<string, unknown> };
}

const navigate = (sessionId: number, target: BrowserNavigation, tab?: string) => call("navigate", { sessionId, tab, target, context: context(LIMITS) });

test("opens a tab on first navigation and returns a snapshot with refs", async () => {
  const page = pageOf(await navigate(1, { url: `${origin}/form` }));
  expect(page).toMatchObject({ tabId: "t1", title: "Form", otherTabs: [], notes: [] });
  expect(page.snapshot).toMatch(/heading "Sign up" \[ref=e\d+\] \[level=1\]/);
  expect(page.snapshot).toMatch(/textbox "Email" \[ref=e\d+\] value="a@b.c"/);
  expect(page.snapshot).toMatch(/button "Send" \[ref=e\d+\] \[disabled\]/);
  expect(page.snapshot).toMatch(/link "Next" \[ref=e\d+\]/);
});

test("supports history navigation within the session's current tab", async () => {
  await navigate(1, { url: `${origin}/second` });
  const back = await navigate(1, { action: "back" });
  expect(back).toMatchObject({ ok: true, value: { tabId: "t1", title: "Form" } });
  const reload = await navigate(1, { action: "reload" });
  expect(reload).toMatchObject({ ok: true, value: { title: "Form" } });
});

test("reports load failures with the Chromium error", async () => {
  const outcome = await navigate(1, { url: "http://127.0.0.1:9/" });
  expect(outcome).toMatchObject({ ok: false, code: "NAVIGATION_FAILED" });
  expect(outcome.ok ? "" : outcome.message).toContain("ERR_UNSAFE_PORT");
});

// 目的：弹窗交给人或 Agent 作答；潜在缺陷：confirm() 被自动取消（用户无法确认删除），或页面停住后 CDP 挂到超时。
test("pauses on JavaScript dialogs until the agent or the user answers", async () => {
  const opened = pageOf(await navigate(1, { url: `${origin}/dialog` }));
  const shown = opened.dialog ?? pageOf(await call("snapshot", { sessionId: 1 })).dialog;
  expect(shown).toMatchObject({ type: "confirm", message: "Continue?", defaultText: "" });
  expect(await call("screenshot", { sessionId: 1, fullPage: false })).toMatchObject({ ok: false, code: "DIALOG_OPEN" });
  expect(await call("screenshot", { sessionId: 1, fullPage: false, region: { x: 0, y: 0, width: 50, height: 50 } })).toMatchObject({ ok: false, code: "DIALOG_OPEN" });
  expect(await call("act", { sessionId: 1, actions: [{ type: "press", key: "Tab", modifiers: [], repeat: 1 }] })).toMatchObject({ ok: false, code: "DIALOG_OPEN" });
  // 调用开始时已有的弹窗必须按编号作答。
  expect(await call("act", { sessionId: 1, actions: [{ type: "dialog", accept: true }] })).toMatchObject({ ok: false, code: "DIALOG_OPEN" });
  const answered = pageOf(await call("act", { sessionId: 1, actions: [{ type: "dialog", accept: true, id: shown!.id }] })) as ActPage;
  expect(answered).toMatchObject({ execution: { steps: Array(1).fill({ status: "done" }), interruption: null }, dialog: null, title: "answered:true" });

  await navigate(1, { url: `${origin}/prompt` });
  await expect.poll(async () => pageOf(await call("snapshot", { sessionId: 1 })).dialog?.type).toBe("prompt");
  const summary = await app.evaluate(() => {
    type Harness = { host: { state(): { tabs: { dialog: { id: number } }[] }; userAnswerDialog(tab: string, id: number, answer: unknown): void } };
    const { host } = (globalThis as unknown as { browserHarness: Harness }).browserHarness;
    const dialog = host.state().tabs[0].dialog;
    host.userAnswerDialog("t1", dialog.id, { accept: true, text: "Ada" });
    return dialog;
  });
  expect(summary).toMatchObject({ type: "prompt", message: "Your name?", defaultText: "x" });
  await expect.poll(async () => pageOf(await call("snapshot", { sessionId: 1 })).title).toBe("name:Ada");
});

// 目的：「点删除 + 确认」一次完成；潜在缺陷：弹窗让点击被误判失败，或后续动作挂到 CDP 超时。
test("answers a dialog opened by an action in the same batch", async () => {
  const page = pageOf(await navigate(1, { url: `${origin}/delete` }));
  const button = refOf(page.snapshot, "button", "Delete");
  const outcome = pageOf(await call("act", { sessionId: 1, actions: [clickOn(button), { type: "dialog", accept: false }] })) as ActPage;
  expect(outcome).toMatchObject({ execution: { steps: [{ status: "unknown" }, { status: "done" }], interruption: { code: "DIALOG_OPEN" } }, title: "deleted:false" });
});

// 目的：页面不能把标签带离网页；潜在缺陷：经脚本跳转读本机文件。
// 网页跳 file: 由 Chromium 自己拦下（不触发 will-navigate），引擎的协议拦截兜住其余非网页协议。
test("keeps scripted navigation to local files from leaving the page", async () => {
  await navigate(1, { url: `${origin}/escape` });
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(await call("snapshot", { sessionId: 1 })).toMatchObject({ ok: true, value: { url: `${origin}/escape`, title: "Escape" } });
});

// 目的：Agent 能按路径打开生成的本机 HTML，样式与同目录链接照常可用；潜在缺陷：本机文件被当成非网页拦下，或本机页面
// 之间的跳转（会触发 will-navigate，与网页跳 file: 不同）被协议拦截挡住。
test("opens local files by path and follows links between them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cosir-local-page-"));
  fs.writeFileSync(path.join(dir, "style.css"), "h1 { color: rgb(255, 0, 0) }");
  fs.writeFileSync(path.join(dir, "首页 示例.html"), `<title>本机首页</title><link rel="stylesheet" href="style.css"><h1>Home</h1><a href="next.html">Next</a>`);
  fs.writeFileSync(path.join(dir, "next.html"), `<title>Next local</title><p>Second local page</p>`);
  const page = observedValueOf(await link("browser_navigate", 31, { url: path.join(dir, "首页 示例.html") }));
  expect(page).toMatchObject({ title: "本机首页" });
  expect(String(page.url)).toMatch(/^file:\/\/.*\/%E9%A6%96%E9%A1%B5%20%E7%A4%BA%E4%BE%8B\.html$/);
  expect(valueOf(await link("browser_evaluate", 31, { expression: "getComputedStyle(document.querySelector('h1')).color" })).value).toBe('"rgb(255, 0, 0)"');
  const next = refOf(String(page.snapshot), "link", "Next");
  await call("act", { sessionId: 31, actions: [clickOn(next)] });
  await expect.poll(async () => pageOf(await call("snapshot", { sessionId: 31 })).title).toBe("Next local");
  // 标签计入全局上限，后面的上限用例按「此前只有 Session 1 的标签」计数。
  await app.evaluate(() => {
    (globalThis as unknown as { browserHarness: { host: { dropSessions(ids: number[]): void } } }).browserHarness.host.dropSessions([31]);
  });
});

// 目的：网站的复制按钮、定位等能力可用（站点权限默认授权）；潜在缺陷：权限检查一律拒绝，网站功能静默失效。
test("grants site permissions", async () => {
  await navigate(32, { url: `${origin}/second` });
  const state = (name: string) => `navigator.permissions.query({ name: "${name}" }).then((status) => status.state)`;
  expect(valueOf(await link("browser_evaluate", 32, { expression: state("clipboard-write") })).value).toBe('"granted"');
  expect(valueOf(await link("browser_evaluate", 32, { expression: state("geolocation") })).value).toBe('"granted"');
  await app.evaluate(() => {
    (globalThis as unknown as { browserHarness: { host: { dropSessions(ids: number[]): void } } }).browserHarness.host.dropSessions([32]);
  });
});

test("recovers from a renderer crash by navigating again", async () => {
  await navigate(1, { url: `${origin}/form` });
  await app.evaluate(() => {
    const { host } = (globalThis as unknown as { browserHarness: { host: { tabs: Map<string, { tab: { view: Electron.WebContentsView } }> } } }).browserHarness;
    host.tabs.get("t1")!.tab.view.webContents.forcefullyCrashRenderer();
  });
  await expect.poll(async () => {
    const outcome = await call("snapshot", { sessionId: 1 });
    return outcome.ok ? "ok" : outcome.code;
  }).toBe("PAGE_CRASHED");
  expect(await navigate(1, { url: `${origin}/second` })).toMatchObject({ ok: true, value: { title: "Second" } });
});

// 目的：Agent 的操作进行中渲染进程崩溃，这次调用立即报 PAGE_CRASHED，随后的导航能恢复标签；潜在缺陷：崩溃页面的原始
// 命令一直不返回，操作永远收不了尾，标签此后的修改一律 OPERATION_UNKNOWN，只能关掉。
test("recovers by navigating after the page crashes during an agent operation", async () => {
  const roomyNavigate = (url: string) => call("navigate", { sessionId: 35, target: { url }, context: context(roomy) });
  const tabId = pageOf(await roomyNavigate(`${origin}/form`)).tabId;
  const running = link("browser_evaluate", 35, { expression: "new Promise((resolve) => setTimeout(resolve, 30000))" });
  await app.evaluate(async (_electron, tabId) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    const { host } = (globalThis as unknown as { browserHarness: { host: { tabs: Map<string, { tab: { view: Electron.WebContentsView } }> } } }).browserHarness;
    host.tabs.get(tabId)!.tab.view.webContents.forcefullyCrashRenderer();
  }, tabId);
  expect(await running).toMatchObject({ ok: false, code: "PAGE_CRASHED" });
  expect(await roomyNavigate(`${origin}/second`)).toMatchObject({ ok: true, value: { title: "Second" } });
  // 标签上限按全部 Session 计：用完即回收，不占后面用例的名额。
  await app.evaluate(() => {
    (globalThis as unknown as { browserHarness: { host: { dropSessions(ids: number[]): void } } }).browserHarness.host.dropSessions([35]);
  });
});

// 目的：标签归属是硬边界、上限生效、删除后回收；潜在缺陷：子 Agent 操作父 Agent 的页面或标签无限增长。
test("keeps tabs per session, enforces limits and drops a session's tabs", async () => {
  const sessionOneTab = pageOf(await navigate(1, { url: `${origin}/second` })).tabId;
  expect(await navigate(2, { url: `${origin}/second` })).toMatchObject({ ok: true });
  expect(await call("snapshot", { sessionId: 2, tab: sessionOneTab })).toMatchObject({ ok: false, code: "TAB_NOT_FOUND" });
  expect(await navigate(3, { url: `${origin}/second` })).toMatchObject({ ok: true });
  expect(await navigate(4, { url: `${origin}/second` })).toMatchObject({ ok: false, code: "TAB_LIMIT" });
  // 后端在链路连上时按这份清单对账回收（删除通知丢失时的兜底）。
  const owners = async () => app.evaluate(() => (globalThis as unknown as { browserHarness: { host: { sessionIds(): number[] } } }).browserHarness.host.sessionIds());
  expect(await owners()).toEqual(expect.arrayContaining([1, 2, 3]));

  await app.evaluate(() => {
    (globalThis as unknown as { browserHarness: { host: { dropSessions(ids: number[]): void } } }).browserHarness.host.dropSessions([2, 3]);
  });
  expect(await owners()).not.toEqual(expect.arrayContaining([2]));
  expect(await owners()).not.toEqual(expect.arrayContaining([3]));
  expect(await call("snapshot", { sessionId: 2 })).toMatchObject({ ok: false, code: "TAB_NOT_FOUND" });
  expect(await navigate(4, { url: `${origin}/second` })).toMatchObject({ ok: true });
});

test("presents a standard Chrome user agent", async () => {
  const title = pageOf(await navigate(5, { url: `${origin}/ua` })).title;
  expect(title).toContain("Chrome/");
  expect(title).not.toContain("Electron");
});

// 目的：停靠区同一时刻只挂一个原生画面、摘下后回到后台视口；潜在缺陷：切标签后旧画面残留在窗口上盖住页面。
test("places one tab at a time on the window and freezes a frame", async () => {
  const first = pageOf(await call("navigate", { sessionId: 6, target: { url: `${origin}/form` }, context: context(roomy) })).tabId;
  const second = pageOf(await call("navigate", { sessionId: 7, target: { url: `${origin}/second` }, context: context(roomy) })).tabId;

  const placement = await app.evaluate((_electron, { first, second }) => {
    type Harness = {
      host: { place(tabId: string, rect: unknown): void; freeze(tabId: string): Promise<string>; tabs: Map<string, { tab: { view: Electron.WebContentsView } }> };
      window: Electron.BrowserWindow;
    };
    const { host, window } = (globalThis as unknown as { browserHarness: Harness }).browserHarness;
    const base = window.contentView.children.length;
    const rect = { x: 10, y: 20, width: 300, height: 200 };
    host.place(first, rect);
    const withFirst = window.contentView.children.length;
    host.place(second, rect);
    const withSecond = window.contentView.children.length;
    const firstAttached = window.contentView.children.includes(host.tabs.get(first)!.tab.view);
    const placed = host.tabs.get(second)!.tab.view.getBounds();
    host.place(second, null);
    return {
      base,
      withFirst,
      withSecond,
      firstAttached,
      placed,
      after: window.contentView.children.length,
      detached: host.tabs.get(second)!.tab.view.getBounds(),
    };
  }, { first, second });

  expect(placement.withFirst).toBe(placement.base + 1);
  expect(placement.withSecond).toBe(placement.base + 1);
  expect(placement.firstAttached).toBe(false);
  // 面板尺寸停稳前（这里同一拍就摘下了）按原视口 1280×800 等比缩放、水平居中、顶部对齐：300×187.5；
  // 摘下时还没停稳，视口保持原大小。
  expect(placement.placed).toEqual({ x: 10, y: 20, width: 300, height: 188 });
  expect(placement.after).toBe(placement.base);
  expect(placement.detached).toEqual({ x: 0, y: 0, width: 1280, height: 800 });

  const frame = await app.evaluate((_electron, { second }) => {
    const { host } = (globalThis as unknown as { browserHarness: { host: { freeze(tabId: string): Promise<string> } } }).browserHarness;
    return host.freeze(second);
  }, { second });
  expect(frame).toMatch(/^data:image\/jpeg;base64,.{100,}/);
});

test("drops the placement when the window's document is replaced", async () => {
  // 整页刷新时面板的卸载清理不执行，没人再发 place(null)：宿主自己随文档作废摆放。
  const tabId = pageOf(await call("navigate", { sessionId: 8, target: { url: `${origin}/form` }, context: context(roomy) })).tabId;

  const result = await app.evaluate(async (_electron, { tabId, origin }) => {
    type Harness = {
      host: { place(tabId: string, rect: unknown): void; tabs: Map<string, { tab: { view: Electron.WebContentsView } }> };
      window: Electron.BrowserWindow;
    };
    const { host, window } = (globalThis as unknown as { browserHarness: Harness }).browserHarness;
    const view = host.tabs.get(tabId)!.tab.view;
    // 占位与视口同大：不起「面板尺寸停稳」计时（200ms），慢机上加载第二页超过它时视口会先跟上面板，断言就不再只看摘下。
    host.place(tabId, { x: 10, y: 20, width: 1280, height: 800 });
    const placed = window.contentView.children.includes(view);
    const placedBounds = view.getBounds();
    await window.webContents.loadURL(`${origin}/second`);
    const afterReload = window.contentView.children.includes(view);
    const viewport = view.getBounds();
    await window.webContents.loadURL("about:blank");
    return { placed, placedBounds, afterReload, viewport };
  }, { tabId, origin });

  expect(result.placed).toBe(true);
  expect(result.placedBounds).toEqual({ x: 10, y: 20, width: 1280, height: 800 });
  expect(result.afterReload).toBe(false);
  // 摘下即离开面板坐标，后台继续按 1280×800 工作。
  expect(result.viewport).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
});

/** 按可访问名称从快照里取 ref。 */
function refOf(snapshot: string, role: string, name: string): string {
  const match = snapshot.match(new RegExp(`${role} "${name}"[^\\n]*\\[ref=(e\\d+)\\]`));
  if (!match) throw new Error(`no ${role} "${name}" in snapshot:\n${snapshot}`);
  return match[1];
}

type ActPage = Page & { execution: { steps: { status: string }[]; interruption: { code: string; message: string } | null } };

test("acts on the page through refs: select, wait, type and submit", async () => {
  const page = pageOf(await call("navigate", { sessionId: 20, target: { url: `${origin}/act` }, context: context(roomy) }));
  const select = refOf(page.snapshot, "combobox", "Color");
  const load = refOf(page.snapshot, "button", "Load");
  const query = refOf(page.snapshot, "textbox", "Query");

  const first = pageOf(await call("act", { sessionId: 20, actions: [
    { type: "select", ref: select, values: ["Blue"] },
    clickOn(load),
    { type: "wait_for", text: "loaded later", seconds: 5 },
  ] })) as ActPage;
  expect(first).toMatchObject({ execution: { steps: Array(3).fill({ status: "done" }), interruption: null }, title: "color:b" });
  expect(first.snapshot).toContain("loaded later");

  const submitted = pageOf(await call("act", { sessionId: 20, actions: [{ type: "type", ref: query, text: "cosir", clear: true, submit: true, keyByKey: false }] })) as ActPage;
  expect(submitted).toMatchObject({ execution: { steps: Array(1).fill({ status: "done" }), interruption: null }, title: "Done" });
  expect(submitted.url).toBe(`${origin}/done?q=cosir`);

  // 目的：导航后旧 ref 一律失效；潜在缺陷：旧序号恰好指到新页面的另一个元素，点错东西。
  const stale = pageOf(await call("act", { sessionId: 20, actions: [clickOn(load)] })) as ActPage;
  expect(stale).toMatchObject({ execution: { interruption: { code: "REF_STALE" } }, title: "Done" });
});

// 目的：清空走浏览器原生编辑（页面收到真实的 beforeinput），清空后不填字也成立；潜在缺陷：在页面里改 value 再补发事件，
// React 的值追踪看不到变化、onChange 不触发，界面空了、应用状态还是旧值；富文本编辑器同样只认原生编辑。
test("clears a field with native editing, with or without new text", async () => {
  const page = pageOf(await call("navigate", { sessionId: 25, target: { url: `${origin}/clear` }, context: context(roomy) }));
  const type = (ref: string, text: string): PageAction => ({ type: "type", ref, text, clear: true, submit: false, keyByKey: false });
  const query = refOf(page.snapshot, "textbox", "Query");
  const rich = refOf(page.snapshot, "textbox", "Rich");
  const cleared = pageOf(await call("act", { sessionId: 25, actions: [type(query, ""), type(rich, "")] })) as ActPage;
  expect(cleared).toMatchObject({ execution: { interruption: null }, title: "||deleteContentForward,deleteContentForward" });
  const replaced = pageOf(await call("act", { sessionId: 25, actions: [type(query, "new"), type(rich, "fresh")] })) as ActPage;
  expect(replaced.title).toMatch(/^new\|fresh\|/);
});

// 目的：等待的范围与快照相同，iframe 与 Shadow DOM 里的文字也等得到；潜在缺陷：只查主文档，快照里看得见的文字等不到，
// 等它消失却立即误报成功（加载中的提示还在就往下做）。
test("waits for text inside iframes and shadow DOM, both appearing and gone", async () => {
  pageOf(await call("navigate", { sessionId: 26, target: { url: `${origin}/wait-frames` }, context: context(roomy) }));
  const waited = pageOf(await call("act", { sessionId: 26, actions: [
    { type: "wait_for", textGone: "Loading inside", seconds: 8 },
    { type: "wait_for", text: "Frame ready", seconds: 1 },
    { type: "wait_for", text: "Shadow ready", seconds: 1 },
  ] })) as ActPage;
  expect(waited.execution).toMatchObject({ steps: Array(3).fill({ status: "done" }), interruption: null });
  const stays = pageOf(await call("act", { sessionId: 26, actions: [{ type: "wait_for", textGone: "Shadow ready", seconds: 1 }] })) as ActPage;
  expect(stays.execution.interruption).toMatchObject({ code: "WAIT_TIMEOUT" });
  // 跨站 iframe 在另一个进程（子会话）里。
  pageOf(await call("navigate", { sessionId: 26, target: { url: `${origin}/frames` }, context: context(roomy) }));
  const cross = pageOf(await call("act", { sessionId: 26, actions: [{ type: "wait_for", text: "Send", seconds: 3 }] })) as ActPage;
  expect(cross.execution.interruption).toBeNull();
});

// 目的：等的是页面上的字；潜在缺陷：拿快照的展示行比，链接地址、角色名、ref 等快照语法被当成页面上的字——
// 等出现立即成功、等消失必然超时。
test("waits for words on the page, not for the snapshot's syntax", async () => {
  pageOf(await call("navigate", { sessionId: 27, target: { url: `${origin}/wait-words` }, context: context(roomy) }));
  const statusOf = async (condition: { text: string } | { textGone: string }) =>
    (pageOf(await call("act", { sessionId: 27, actions: [{ type: "wait_for", ...condition, seconds: 0.3 }] })) as ActPage).execution.steps[0]!.status;
  for (const word of ["Done", "Reload", "Submit", "Close", "logo"]) {
    expect(await statusOf({ text: word }), word).toBe("done");
    expect(await statusOf({ textGone: word }), word).toBe("failed");
  }
  for (const word of ["Loading", "button", "link", "image", "ref=", "url=", "HiddenWord"]) {
    expect(await statusOf({ text: word }), word).toBe("failed");
    expect(await statusOf({ textGone: word }), word).toBe("done");
  }
});

// 目的：长页面后半段的元素也能读到并操作，ref 跨快照不变；潜在缺陷：截断之后的内容对 Agent 永远不可见。
test("pages long snapshots with stable refs, then hovers, presses shortcuts and scrolls areas", async () => {
  const page = pageOf(await call("navigate", { sessionId: 24, target: { url: `${origin}/rich` }, context: context(roomy) }));
  const note = page.snapshot.split("\n").at(-1)!;
  expect(note).toMatch(/read on with from_line=\d+$/);
  const menu = refOf(page.snapshot, "button", "Menu");
  const inside = refOf(page.snapshot, "button", "Inside");

  // 按截断提示一页页往下读，直到最后一页。
  let rest = page.snapshot;
  for (let next = rest.match(/read on with from_line=(\d+)$/); next; next = rest.match(/read on with from_line=(\d+)$/)) {
    rest = pageOf(await call("snapshot", { sessionId: 24, view: { fromLine: Number(next[1]) } })).snapshot;
  }
  const last = refOf(rest, "link", "Item 799");
  expect(refOf(pageOf(await call("snapshot", { sessionId: 24, view: { fromLine: 1 } })).snapshot, "button", "Menu")).toBe(menu);

  const acted = pageOf(await call("act", { sessionId: 24, actions: [
    { type: "wait_for", textGone: "Loading", seconds: 5 },
    { type: "hover", target: { ref: menu } },
    { type: "press", key: "k", modifiers: ["ControlOrMeta"], repeat: 1 },
    { type: "scroll", direction: "down", ref: inside },
    { type: "scroll", direction: "down" },
    { type: "scroll", ref: last },
  ] })) as ActPage;
  expect(acted).toMatchObject({ execution: { steps: Array(6).fill({ status: "done" }), interruption: null }, title: "shortcut" });
  expect(acted.snapshot).toContain("Hidden item");

  // 目的：滚到底要报出来；潜在缺陷：无限滚动的批次空转，模型以为加载了更多。
  const end = pageOf(await call("act", { sessionId: 24, actions: [{ type: "scroll", direction: "down", ref: inside }] })) as ActPage;
  expect(end).toMatchObject({ execution: { interruption: { code: "SCROLL_END", message: "this area is already at the bottom" } } });
});

// 目的：有些站点让 body 而不是 html 滚动；潜在缺陷：滚动目标固定为 document.scrollingElement，body 是真实滚动器时
// 不滚却报「已经到底」，模型以为内容读完。
test("scrolls the page when body is the scroll container, with and without a ref", async () => {
  const page = pageOf(await call("navigate", { sessionId: 30, target: { url: `${origin}/body-scroll` }, context: context(roomy) }));
  const top = refOf(page.snapshot, "button", "Top");
  const scrollTop = async () => Number(valueOf(await link("browser_evaluate", 30, { expression: "document.body.scrollTop" })).value as string);

  const byPage = pageOf(await call("act", { sessionId: 30, actions: [{ type: "scroll", direction: "down" }] })) as ActPage;
  expect(byPage).toMatchObject({ execution: { steps: [{ status: "done" }], interruption: null } });
  const afterPage = await scrollTop();
  expect(afterPage).toBeGreaterThan(0);

  const byRef = pageOf(await call("act", { sessionId: 30, actions: [{ type: "scroll", direction: "down", ref: top }] })) as ActPage;
  expect(byRef).toMatchObject({ execution: { steps: [{ status: "done" }], interruption: null } });
  expect(await scrollTop()).toBeGreaterThan(afterPage);

  let ended: ActPage | null = null;
  for (let index = 0; index < 8 && ended === null; index += 1) {
    const outcome = pageOf(await call("act", { sessionId: 30, actions: [{ type: "scroll", direction: "down" }] })) as ActPage;
    if (outcome.execution.interruption?.code === "SCROLL_END") ended = outcome;
  }
  expect(ended?.execution.interruption).toMatchObject({ code: "SCROLL_END", message: "the page is already at the bottom" });
  expect(ended?.execution.steps[0]).toMatchObject({ status: "failed" });
});

// 目的：普通 html 视口页滚到底要报「已到底」而不是「页面不可滚」；潜在缺陷：可滚性判定换了、文案分支还用旧谓词。
test("reports already at the bottom on an ordinary page", async () => {
  pageOf(await call("navigate", { sessionId: 34, target: { url: `${origin}/viewport` }, context: context(roomy) }));
  let ended: ActPage | null = null;
  for (let index = 0; index < 20 && ended === null; index += 1) {
    const page = pageOf(await call("act", { sessionId: 34, actions: [{ type: "scroll", direction: "down" }] })) as ActPage;
    if (page.execution.interruption?.code === "SCROLL_END") ended = page;
  }
  expect(ended?.execution.interruption).toMatchObject({ code: "SCROLL_END", message: "the page is already at the bottom" });
  expect(ended?.execution.steps[0]).toMatchObject({ status: "failed" });
});

// 目的：常见 reset 让 html/body 都是 100% 高、body 写 overflow，真实滚动器仍是 html/viewport；潜在缺陷：把 body 当滚动器，
// 不滚却报「已经到底」，把原本正常的页面改坏（P1-2 修复的回归面）。
test("keeps scrolling when html and body are both full height", async () => {
  for (const [sessionId, pagePath] of [[31, "/height-only"], [32, "/height-only-scroll"]] as const) {
    const page = pageOf(await call("navigate", { sessionId, target: { url: `${origin}${pagePath}` }, context: context(roomy) }));
    const top = refOf(page.snapshot, "button", "Top");
    const scrollY = async () => Number(valueOf(await link("browser_evaluate", sessionId, { expression: "window.scrollY" })).value as string);

    const byPage = pageOf(await call("act", { sessionId, actions: [{ type: "scroll", direction: "down" }] })) as ActPage;
    expect(byPage).toMatchObject({ execution: { steps: [{ status: "done" }], interruption: null } });
    const afterPage = await scrollY();
    expect(afterPage).toBeGreaterThan(0);

    const byRef = pageOf(await call("act", { sessionId, actions: [{ type: "scroll", direction: "down", ref: top }] })) as ActPage;
    expect(byRef).toMatchObject({ execution: { steps: [{ status: "done" }], interruption: null } });
    expect(await scrollY()).toBeGreaterThan(afterPage);
  }
});

// 目的：Agent 能把本机文件交给网页——经它的点击打开的选文件框，或直接交给文件输入框；潜在缺陷：选文件框被拦下后
// 无路可走，或文件没进输入框、页面读到空文件。也核对 target=_blank 链接开成同一 Session 的标签。
test("uploads through the file chooser an action opened, and opens target=_blank links as tabs of the same session", async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cosir-upload-")), "report.txt");
  fs.writeFileSync(file, "hello");
  const page = pageOf(await call("navigate", { sessionId: 21, target: { url: `${origin}/act` }, context: context(roomy) }));
  const upload = refOf(page.snapshot, "button", "Upload");
  const popup = refOf(page.snapshot, "link", "Popup");
  const after = pageOf(await call("act", { sessionId: 21, actions: [clickOn(upload), { type: "upload", paths: [file] }, clickOn(popup)] })) as ActPage;
  expect(after).toMatchObject({ execution: { steps: Array(3).fill({ status: "done" }), interruption: null } });
  const chosen = "(() => { const [f] = document.querySelector('input[type=file]').files; return f.name + ':' + f.size; })()";
  expect(valueOf(await link("browser_evaluate", 21, { expression: chosen })).value).toBe('"report.txt:5"');
  await expect.poll(async () => {
    const tabs = await call("manageTabs", { sessionId: 21, action: "list" });
    return tabs.ok ? (tabs.value as unknown as unknown[]).length : 0;
  }).toBe(2);
  const notes = [...after.notes, ...pageOf(await call("snapshot", { sessionId: 21 })).notes].join("\n");
  expect(notes).toContain("the page opened a file chooser");
  expect(notes).toMatch(/opened .*\/second in a new tab t\d+/);

  // 直接交给文件输入框（经线上形状）；宿主只收后端解析好的绝对路径。
  const direct = observedValueOf(await link("browser_act", 21, { tab: after.tabId, actions: [{ type: "upload", paths: [file], ref: upload }] }));
  expect(direct).toMatchObject({ execution: { steps: Array(1).fill({ status: "done" }), interruption: null } });
  expect(await link("browser_act", 21, { tab: after.tabId, actions: [{ type: "upload", paths: ["report.txt"], ref: upload }] })).toMatchObject({ ok: false, code: "INVALID_PARAMS" });
});

// 目的：用户正在页面上操作时 Agent 不抢；潜在缺陷：Agent 的点击打断用户的登录输入。
test("refuses to act while the user is typing in the page", async () => {
  // 唯一的地址：按地址找网页视图，不能与别的用例的标签重名。
  const page = pageOf(await call("navigate", { sessionId: 22, target: { url: `${origin}/act?typing` }, context: context(roomy) }));
  await app.evaluate(({ webContents }, tabUrl) => {
    const contents = webContents.getAllWebContents().find((item) => item.getURL() === tabUrl)!;
    contents.sendInputEvent({ type: "keyDown", keyCode: "A" });
  }, page.url);
  // sendInputEvent 异步派发：等事件到达页面，再让 Agent 动手。
  await new Promise((resolve) => setTimeout(resolve, 200));
  const refused = await call("act", { sessionId: 22, actions: [{ type: "press", key: "Tab", modifiers: [], repeat: 1 }] });
  expect(refused).toMatchObject({ ok: false, code: "USER_ACTIVE" });
});

// 目的：没摆上面板的标签挂在宿主的隐藏停靠窗口上、照常截图；潜在缺陷：视图摘离窗口后在 Windows / Linux 上没有合成器，
// 截图一直等不到一帧（PAGE_UNRESPONSIVE），或停靠窗口被显示出来、混进主窗口。
test("parks background tabs on a hidden window of their own and still screenshots them", async () => {
  const tabId = pageOf(await call("navigate", { sessionId: 24, target: { url: `${origin}/form` }, context: context(roomy) })).tabId;
  const parking = await app.evaluate(({ BrowserWindow }, tabId) => {
    type Harness = { host: { tabs: Map<string, { tab: { view: Electron.WebContentsView } }> }; window: Electron.BrowserWindow };
    const { host, window } = (globalThis as unknown as { browserHarness: Harness }).browserHarness;
    const view = host.tabs.get(tabId)!.tab.view;
    const holders = BrowserWindow.getAllWindows().filter((candidate) => candidate.contentView.children.includes(view));
    return {
      holders: holders.length,
      onMain: holders.includes(window),
      visible: holders.some((holder) => holder.isVisible()),
      focusable: holders.some((holder) => holder.isFocusable()),
    };
  }, tabId);
  expect(parking).toEqual({ holders: 1, onMain: false, visible: false, focusable: false });
  const shot = await call("screenshot", { sessionId: 24, fullPage: false });
  expect(shot.ok, JSON.stringify(shot)).toBe(true);
  expect((shot as unknown as { value: { image: string } }).value.image).toMatch(/^data:image\/jpeg;base64,.{100,}/);
});

test("screenshots in CSS pixels and manages the session's tabs", async () => {
  await call("navigate", { sessionId: 23, target: { url: `${origin}/form` }, context: context(roomy) });
  const second = pageOf(await call("navigate", { sessionId: 23, newTab: true, target: { url: `${origin}/second` }, context: context(roomy) }));

  const shot = await call("screenshot", { sessionId: 23, fullPage: false });
  expect(shot.ok).toBe(true);
  const size = await app.evaluate(({ nativeImage }, image) => nativeImage.createFromDataURL(image).getSize(), (shot as unknown as { value: { image: string } }).value.image);
  expect(size).toEqual({ width: 1280, height: 800 });

  const listed = await call("manageTabs", { sessionId: 23, action: "list" });
  expect(listed).toMatchObject({ ok: true, value: [{ current: false }, { tabId: second.tabId, current: true, title: "Second" }] });
  const first = (listed as unknown as { value: { tabId: string }[] }).value[0].tabId;
  expect(await call("manageTabs", { sessionId: 23, action: "select", tab: first })).toMatchObject({ ok: true, value: [{ tabId: first, current: true }, { current: false }] });
  expect(await call("manageTabs", { sessionId: 23, action: "close", tab: first })).toMatchObject({ ok: true, value: [{ tabId: second.tabId, current: true }] });
});

// 目的：初始化前就归 Host 持有；删除 Session 同时回收真实 Chromium 资源，迟到初始化不能复活标签。
test("drops a tab during initialization and destroys its webContents", async () => {
  const result = await app.evaluate(async () => {
    type HarnessHost = {
      userOpen(sessionId: number, context: { limits: { perSession: number; total: number }; downloadDir: string }): Promise<string>;
      manageTabs(request: { sessionId: number; action: "list"; context: unknown }): { tabId: string }[];
      dropSessions(ids: number[]): void;
      tabs: Map<string, { tab: { view: Electron.WebContentsView } }>;
    };
    const { host } = (globalThis as unknown as { browserHarness: { host: HarnessHost } }).browserHarness;
    const context = { limits: { perSession: 5, total: 50 }, downloadDir: "/tmp" };
    const opening = host.userOpen(99, context);
    const listed = host.manageTabs({ sessionId: 99, action: "list", context });
    const contents = host.tabs.get(listed[0].tabId)!.tab.view.webContents;
    const destroyed = new Promise<void>((resolve) => contents.once("destroyed", () => resolve()));
    host.dropSessions([99]);
    const code = await opening.then(() => "opened", (error: { code: string }) => error.code);
    await destroyed;
    return { listed: listed.length, code, destroyed: contents.isDestroyed(), remaining: host.manageTabs({ sessionId: 99, action: "list", context }) };
  });
  expect(result).toEqual({ listed: 1, code: "TAB_NOT_FOUND", destroyed: true, remaining: [] });
});


// 目的：弹窗式登录要把结果交回来源页；潜在缺陷：重开新标签丢了 opener，登录成功但来源页永远收不到。
test("keeps the opener for windows the page opens, and drops them when they close themselves", async () => {
  const page = pageOf(await call("navigate", { sessionId: 30, target: { url: `${origin}/opener` }, context: context(roomy) }));
  const signIn = refOf(page.snapshot, "button", "Sign in");
  // 备注读一次就清空：每次快照的都收起来。
  const notes = [...pageOf(await call("act", { sessionId: 30, actions: [clickOn(signIn)] })).notes];
  const look = async () => {
    const opener = pageOf(await call("snapshot", { sessionId: 30, tab: page.tabId }));
    notes.push(...opener.notes);
    return opener.title;
  };
  await expect.poll(look).toBe("got:token-123");
  await expect.poll(async () => {
    const tabs = await call("manageTabs", { sessionId: 30, action: "list" });
    return tabs.ok ? (tabs.value as unknown as unknown[]).length : -1;
  }).toBe(1);
  await look();
  expect(notes.join("\n")).toMatch(/opened .*\/child in a new tab t\d+/);
  expect(notes.join("\n")).toMatch(/tab t\d+ \(opened by this page\) closed itself/);
});

// 目的：下载落到 Session 的下载目录并告诉 Agent 路径；潜在缺陷：下载被静默丢掉，Agent 以为导出没反应。
test("saves downloads into the tab's download directory and reports them", async () => {
  const page = pageOf(await call("navigate", { sessionId: 31, target: { url: `${origin}/download` }, context: context(roomy) }));
  const clicked = pageOf(await call("act", { sessionId: 31, actions: [clickOn(refOf(page.snapshot, "link", "Export"))] }));
  const target = path.join(DOWNLOAD_DIR, "report.csv");
  await expect.poll(() => fs.existsSync(target) && fs.readFileSync(target, "utf8")).toBe("a,b\n1,2\n");
  const downloads = await app.evaluate((_electron, tabId) => {
    const { host } = (globalThis as unknown as { browserHarness: { host: { state(): { downloads: { tabId: string }[] } } } }).browserHarness;
    return host.state().downloads.filter((item) => item.tabId === tabId);
  }, page.tabId);
  expect(downloads).toMatchObject([{ filename: "report.csv", path: target, state: "completed" }]);
  // 小文件可能在动作返回前就下完：「完成」备注随动作结果或之后的快照到来。
  const notes = [...clicked.notes, ...pageOf(await call("snapshot", { sessionId: 31 })).notes].join("\n");
  expect(notes).toContain(`finished: ${target}`);
});

// 目的：默认视口跟随面板、按真实大小显示，点击与截图都按它；潜在缺陷：固定视口被缩到看不清，或视口跟上后合成点击
// 仍按旧缩放换算、落到别处。
test("follows the panel size at full scale once it settles and clicks accurately", async () => {
  const page = pageOf(await call("navigate", { sessionId: 33, target: { url: `${origin}/far` }, context: context(roomy) }));
  const tabId = page.tabId;
  await app.evaluate((_electron, tabId) => {
    (globalThis as unknown as { browserHarness: { host: { place(tabId: string, rect: unknown): void } } }).browserHarness.host.place(tabId, { x: 0, y: 0, width: 640, height: 400 });
  }, tabId);
  await expect.poll(() => app.evaluate((_electron, tabId) => {
    type Harness = { host: { tabs: Map<string, { tab: { view: Electron.WebContentsView } }> } };
    return (globalThis as unknown as { browserHarness: Harness }).browserHarness.host.tabs.get(tabId)!.tab.view.webContents.executeJavaScript("innerWidth");
  }, tabId)).toBe(640);
  const snapshot = pageOf(await call("snapshot", { sessionId: 33 }));
  const clicked = pageOf(await call("act", { sessionId: 33, actions: [clickOn(refOf(snapshot.snapshot, "button", "Far"))] }));
  expect(clicked.title, JSON.stringify(clicked)).toBe("far clicked");
  const shot = await call("screenshot", { sessionId: 33, fullPage: false });
  const size = await app.evaluate(({ nativeImage }, image) => nativeImage.createFromDataURL(image).getSize(), (shot as unknown as { value: { image: string } }).value.image);
  // 截图是可视视口、不含常驻滚动条：/far 在 640×400 下两向都滚动，系统显示经典滚动条时（macOS「自动」且接了鼠标、
  // Windows）每边少 15px。按页面自己报告的可视区域比，与系统滚动条设置无关；倍率或缩放出错时仍对不上。
  const visible = await app.evaluate((_electron, tabId) => {
    type Harness = { host: { tabs: Map<string, { tab: { view: Electron.WebContentsView } }> } };
    return (globalThis as unknown as { browserHarness: Harness }).browserHarness.host.tabs.get(tabId)!.tab.view.webContents.executeJavaScript(
      "({ width: document.documentElement.clientWidth, height: document.documentElement.clientHeight })",
    );
  }, tabId);
  expect(size).toEqual(visible);
  await app.evaluate((_electron, tabId) => {
    (globalThis as unknown as { browserHarness: { host: { place(tabId: string, rect: unknown): void } } }).browserHarness.host.place(tabId, null);
  }, tabId);
});

// 目的：Agent 固定视口后，面板缩放显示时视口与点击不变；潜在缺陷：固定的视口随面板变窄切到移动版布局，或合成点击
// 按视图坐标落到别处。
test("keeps a pinned viewport and clicks accurately while the tab is shown scaled", async () => {
  const page = pageOf(await call("navigate", {
    sessionId: 32, target: { url: `${origin}/far` }, context: context(roomy),
    emulation: { viewport: { width: 1280, height: 800, mobile: false } },
  }));
  const width = await app.evaluate(async (_electron, tabId) => {
    type Harness = { host: { place(tabId: string, rect: unknown): void; tabs: Map<string, { tab: { view: Electron.WebContentsView } }> } };
    const { host } = (globalThis as unknown as { browserHarness: Harness }).browserHarness;
    host.place(tabId, { x: 0, y: 0, width: 640, height: 400 });
    await new Promise((resolve) => setTimeout(resolve, 300));
    return host.tabs.get(tabId)!.tab.view.webContents.executeJavaScript("innerWidth");
  }, page.tabId);
  expect(width).toBe(1280);
  const clicked = pageOf(await call("act", { sessionId: 32, actions: [clickOn(refOf(page.snapshot, "button", "Far"))] }));
  expect(clicked.title, JSON.stringify(clicked)).toBe("far clicked");
  const shot = await call("screenshot", { sessionId: 32, fullPage: false });
  const size = await app.evaluate(({ nativeImage }, image) => nativeImage.createFromDataURL(image).getSize(), (shot as unknown as { value: { image: string } }).value.image);
  expect(size).toEqual({ width: 1280, height: 800 });
  await app.evaluate((_electron, tabId) => {
    (globalThis as unknown as { browserHarness: { host: { place(tabId: string, rect: unknown): void } } }).browserHarness.host.place(tabId, null);
  }, page.tabId);
});

/** 当前 Session 的标签 id 列表。 */
async function tabIds(sessionId: number): Promise<string[]> {
  const tabs = await call("manageTabs", { sessionId, action: "list" });
  return tabs.ok ? (tabs.value as unknown as { tabId: string }[]).map((item) => item.tabId) : [];
}

// 目的：页面开出的窗口一加载就弹窗时等人作答；潜在缺陷：初始化撞上弹窗失败，标签被直接关掉。
test("keeps a window that alerts while loading until its dialog is answered", async () => {
  const page = pageOf(await call("navigate", { sessionId: 40, target: { url: `${origin}/popup-alert` } }));
  await call("act", { sessionId: 40, actions: [clickOn(refOf(page.snapshot, "button", "Open"))] });
  await expect.poll(() => tabIds(40)).toHaveLength(2);
  const popup = (await tabIds(40))[1];
  const paused = pageOf(await call("snapshot", { sessionId: 40, tab: popup }));
  expect(paused.dialog).toMatchObject({ type: "alert", message: "Sign-in failed" });
  const answered = pageOf(await call("act", { sessionId: 40, tab: popup, actions: [{ type: "dialog", accept: true, id: paused.dialog!.id }] })) as ActPage;
  expect(answered).toMatchObject({ execution: { steps: Array(1).fill({ status: "done" }), interruption: null }, dialog: null, title: "after alert" });
});

// 目的：过时的作答不落到新弹窗上；潜在缺陷：用户点的是上一个弹窗的「确定」，却确认了紧接着弹出的那个。
test("ignores an answer meant for a dialog that is no longer showing", async () => {
  await call("navigate", { sessionId: 41, target: { url: `${origin}/two-dialogs` } });
  await expect.poll(async () => pageOf(await call("snapshot", { sessionId: 41 })).dialog?.type).toBe("alert");
  const first = pageOf(await call("snapshot", { sessionId: 41 })).dialog!;
  await call("act", { sessionId: 41, actions: [{ type: "dialog", accept: true, id: first.id }] });
  await expect.poll(async () => pageOf(await call("snapshot", { sessionId: 41 })).dialog?.type).toBe("confirm");
  await app.evaluate((_electron, { id }) => {
    type Harness = { host: { state(): { tabs: { tabId: string; sessionId: number }[] }; userAnswerDialog(tab: string, id: number, answer: unknown): void } };
    const { host } = (globalThis as unknown as { browserHarness: Harness }).browserHarness;
    const tab = host.state().tabs.find((item) => item.sessionId === 41)!;
    host.userAnswerDialog(tab.tabId, id, { accept: true });
  }, { id: first.id });
  expect(pageOf(await call("snapshot", { sessionId: 41 })).dialog).toMatchObject({ type: "confirm", message: "second?" });
});

// 目的：同进程的标签一起停住时指明去哪答；潜在缺陷：来源标签的 CDP 空等 10 秒报「无响应」。
test("tells a tab that shares a paused process which tab to answer", async () => {
  const page = pageOf(await call("navigate", { sessionId: 42, target: { url: `${origin}/popup-confirm` } }));
  await call("act", { sessionId: 42, actions: [clickOn(refOf(page.snapshot, "button", "Open"))] });
  await expect.poll(() => tabIds(42)).toHaveLength(2);
  const popup = (await tabIds(42))[1];
  await expect.poll(async () => pageOf(await call("snapshot", { sessionId: 42, tab: popup })).dialog?.type).toBe("confirm");
  const started = Date.now();
  const opener = await call("snapshot", { sessionId: 42, tab: page.tabId });
  expect(opener).toMatchObject({ ok: false, code: "DIALOG_OPEN" });
  expect(opener.ok ? "" : opener.message).toContain(`tab ${popup} (this session)`);
  expect(Date.now() - started).toBeLessThan(5_000);
  const dialog = pageOf(await call("snapshot", { sessionId: 42, tab: popup })).dialog!;
  await call("act", { sessionId: 42, tab: popup, actions: [{ type: "dialog", accept: true, id: dialog.id }] });
  expect(await call("snapshot", { sessionId: 42, tab: page.tabId })).toMatchObject({ ok: true });
});

// 目的：下载归 Session 不归标签；潜在缺陷：弹出页下载后自己关闭，下载被一起取消、结果也没人收到。
test("finishes a download started by a window that then closes itself", async () => {
  const page = pageOf(await call("navigate", { sessionId: 43, target: { url: `${origin}/popup-download` } }));
  const notes = [...pageOf(await call("act", { sessionId: 43, actions: [clickOn(refOf(page.snapshot, "button", "Export"))] })).notes];
  await expect.poll(async () => {
    notes.push(...pageOf(await call("snapshot", { sessionId: 43 })).notes);
    return (await tabIds(43)).length;
  }).toBe(1);
  await expect.poll(async () => {
    notes.push(...pageOf(await call("snapshot", { sessionId: 43 })).notes);
    return notes.join("\n");
  }).toMatch(/the download "report.*\.csv" finished/);
  const states = await app.evaluate(() => {
    const { host } = (globalThis as unknown as { browserHarness: { host: { state(): { downloads: { sessionId: number; state: string }[] } } } }).browserHarness;
    return host.state().downloads.filter((item) => item.sessionId === 43).map((item) => item.state);
  });
  expect(states).toEqual(["completed"]);
});


// 目的：主文档的 HTTP 状态码要报出来；潜在缺陷：404 / 500 页面按成功返回，Agent 以为页面正常。也经线上路径核对字段。
test("reports the main document's HTTP status over the wire", async () => {
  const missing = valueOf(await link("browser_navigate", 50, { url: `${origin}/does-not-exist` }));
  expect(missing).toMatchObject({ status: 404, emulation: { width: 1280, height: 800, mobile: false, color_scheme: null } });
  // 主文档请求在导航提交前就记下，仍算这个页面的：默认读取（不给 since）就看得到它。
  const documents = valueOf(await link("browser_logs", 50, { kind: "network", failed_only: true }));
  expect(documents.entries).toMatchObject([{ url: `${origin}/does-not-exist`, status: 404, resource_type: "Document" }]);
  const ok = valueOf(await link("browser_navigate", 50, { url: `${origin}/form` }));
  expect(ok).toMatchObject({ status: 200, title: "Form", new_logs: { console_errors: 0, console_warnings: 0, failed_requests: 0 } });
  // 主框架没加载成功：页面已不是上一个文档，不能沿用它的状态码。
  expect(await link("browser_navigate", 50, { url: "http://127.0.0.1:9/" })).toMatchObject({ ok: false, code: "NAVIGATION_FAILED" });
  expect(valueOf(await link("browser_snapshot", 50, {})).status).toBeNull();
  expect(await link("browser_act", 50, { actions: [{ type: "click", ref: "e1", bogus: true }] })).toMatchObject({ ok: false, code: "INVALID_PARAMS" });
});

// 目的：导航没有打开新页面（转成下载、204）时及时返回原页面并说明；潜在缺陷：加载事件一个都不来，空等满 30 秒
// 报失败，模型重试又下载一次。
test("returns promptly with a note when a navigation opens no new page", async () => {
  valueOf(await link("browser_navigate", 54, { url: `${origin}/form` }));
  for (const target of ["/report.csv", "/no-content"]) {
    const started = Date.now();
    const page = valueOf(await link("browser_navigate", 54, { url: `${origin}${target}` }));
    expect(Date.now() - started, target).toBeLessThan(5_000);
    expect(page, target).toMatchObject({ title: "Form", url: `${origin}/form`, status: 200 });
    expect((page.notes as string[]).join("\n"), target).toContain(`opening ${origin}${target} did not open a new page`);
  }
  // 页面还是原来的：日志的「当前页面」没有被那次没换文档的导航挪走。
  const documents = valueOf(await link("browser_logs", 54, { kind: "network", pattern: "/form" }));
  expect(documents.entries).toMatchObject([{ url: `${origin}/form`, status: 200, resource_type: "Document" }]);
});

// 目的：唯一的结束信号是加载状态结束；潜在缺陷：重定向或加载中脚本跳转时加载状态中途结束，提前返回旧页面或误报「没有打开」。
test("follows redirects, script redirects and history to the page that ends up loaded", async () => {
  valueOf(await link("browser_navigate", 55, { url: `${origin}/form` }));
  const redirected = valueOf(await link("browser_navigate", 55, { url: `${origin}/moved` }));
  expect(redirected).toMatchObject({ title: "Responsive", url: `${origin}/responsive`, status: 200 });
  const bounced = valueOf(await link("browser_navigate", 55, { url: `${origin}/bounce` }));
  expect(bounced).toMatchObject({ title: "Responsive", url: `${origin}/responsive` });
  for (const page of [redirected, bounced]) expect((page.notes as string[]).join("\n")).not.toContain("did not open");
  const back = valueOf(await link("browser_navigate", 55, { action: "back" }));
  const forward = valueOf(await link("browser_navigate", 55, { action: "forward" }));
  for (const page of [back, forward]) {
    expect(page).toMatchObject({ title: "Responsive", status: 200 });
    expect((page.notes as string[]).join("\n")).not.toContain("did not open");
  }
  const hash = valueOf(await link("browser_navigate", 55, { url: `${origin}/responsive#later` }));
  expect(hash).toMatchObject({ url: `${origin}/responsive#later` });
});

// 目的：编码时排查页面问题要看得到 console 与网络；潜在缺陷：异常与失败请求丢失，或读日志吞掉了页面结果的计数。
test("captures console messages, uncaught errors and failed requests, and pages through them", async () => {
  const page = valueOf(await link("browser_navigate", 51, { url: `${origin}/noisy` }));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const errors = valueOf(await link("browser_logs", 51, { kind: "console", level: "error" }));
  const texts = (errors.entries as { text: string }[]).map((entry) => entry.text).join("\n");
  expect(texts).toContain("bad thing");
  expect(texts).toContain("uncaught boom");
  expect(texts).not.toContain("hello log");
  expect(texts).not.toContain("Electron Security Warning");
  const failed = valueOf(await link("browser_logs", 51, { kind: "network", failed_only: true }));
  expect(failed.entries).toMatchObject([{ method: "GET", url: `${origin}/api/missing`, status: 404, resource_type: "Fetch" }]);
  // 读日志不消费页面结果的「上次以来」：导航结果与随后快照的计数合起来恰好是全部新错误（不重复、不遗漏）。
  const snapshot = valueOf(await link("browser_snapshot", 51, {}));
  const counted = (result: Record<string, unknown>) => result.new_logs as { console_errors: number; failed_requests: number };
  expect(counted(snapshot).console_errors + counted(page).console_errors).toBe(2);
  expect(counted(snapshot).failed_requests + counted(page).failed_requests).toBe(1);
  expect(valueOf(await link("browser_snapshot", 51, {})).new_logs).toEqual({ console_errors: 0, console_warnings: 0, failed_requests: 0 });
  const all = valueOf(await link("browser_logs", 51, { kind: "console", since: 0 }));
  const fresh = valueOf(await link("browser_logs", 51, { kind: "console", since: all.next as number }));
  expect(fresh.entries).toEqual([]);
});

type WireEntry = { seq: number; url: string; status: number | null; body: { state: string; mime: string | null; size: number | null } | null };

// 目的：调试自己的应用时看得到接口实际返回了什么；潜在缺陷：渲染进程不保留正文（缓冲太小）、二进制被当文本、
// 重定向的正文串到上一跳，或换页后正文就读不到了。
test("captures response bodies when requests end and keeps them readable after navigating", async () => {
  await link("browser_navigate", 70, { url: `${origin}/api-calls` });
  await expect.poll(async () => valueOf(await link("browser_snapshot", 70, {})).title).toBe("done");
  const listed = () => link("browser_logs", 70, { kind: "network", since: 0 }).then((outcome) => valueOf(outcome).entries as WireEntry[]);
  await expect.poll(async () => (await listed()).find((entry) => entry.url.endsWith("/api/save"))?.body?.state).toBe("text");
  const entries = await listed();
  const byPath = (path: string) => entries.filter((entry) => entry.url === `${origin}${path}`);
  expect(byPath("/api/bin")[0].body).toMatchObject({ state: "binary", mime: "image/png" });
  expect(byPath("/api/redirect").map((entry) => entry.body)).toEqual([null]);
  expect(byPath("/api/ok")[0].body).toMatchObject({ state: "text", mime: "application/json" });
  expect(byPath("/sse")[0].body).toMatchObject({ state: "streaming" });
  await expect.poll(async () => (await listed()).find((entry) => entry.url.endsWith("/api/big"))?.body?.state).toBe("text");
  const big = (await listed()).find((entry) => entry.url.endsWith("/api/big"))!;
  const bigBody = valueOf(await link("browser_logs", 70, { kind: "network", body: big.seq })).body as { size: number; truncated: boolean; text: string };
  expect(bigBody.truncated).toBe(true);
  expect(bigBody.size).toBeGreaterThan(300 * 1024);
  expect(Buffer.byteLength(bigBody.text)).toBeLessThanOrEqual(256 * 1024);
  const save = byPath("/api/save")[0];
  const read = valueOf(await link("browser_logs", 70, { kind: "network", body: save.seq }));
  expect(read).toMatchObject({ kind: "response_body", entry: { seq: save.seq, status: 500 }, body: { state: "text", text: '{"error":"quota exceeded"}', truncated: false } });

  await link("browser_navigate", 70, { url: `${origin}/second` });
  expect(valueOf(await link("browser_logs", 70, { kind: "network", body: save.seq }))).toMatchObject({ body: { state: "text", text: '{"error":"quota exceeded"}' } });
  expect(await link("browser_logs", 70, { kind: "network", body: 999_999 })).toMatchObject({ ok: false, code: "INVALID_PARAMS" });
});

// 目的：核心场景「拿到响应就 alert」也读得到正文；潜在缺陷：采集抢不过弹窗，被闸门拒绝后永久丢失。
test("reads the body of a request whose response opened a dialog, once the dialog is answered", async () => {
  await link("browser_navigate", 71, { url: `${origin}/save-fail` });
  let dialog: { id: number } | null = null;
  await expect.poll(async () => { dialog = valueOf(await link("browser_snapshot", 71, {})).dialog as { id: number } | null; return dialog; }).not.toBeNull();
  // 页面停着时日志照样能读；正文这时可能已采下，也可能在等弹窗答完。
  const paused = valueOf(await link("browser_logs", 71, { kind: "network" })).entries as WireEntry[];
  const save = paused.find((entry) => entry.url.endsWith("/api/save"))!;
  expect(["text", "deferred"]).toContain(save.body?.state);

  await link("browser_act", 71, { actions: [{ type: "dialog", accept: true, id: dialog!.id }] });
  await expect.poll(async () => (valueOf(await link("browser_logs", 71, { kind: "network", body: save.seq })).body as { state: string }).state).toBe("text");
  expect(valueOf(await link("browser_logs", 71, { kind: "network", body: save.seq }))).toMatchObject({ body: { text: '{"error":"quota exceeded"}' } });
});

// 目的：执行 JS 拿到值或错误，脚本弹窗时页面停住要报出来；潜在缺陷：抛错被当作调用失败，或弹窗让调用挂到超时。
test("evaluates expressions, reports script errors and dialogs the script opens", async () => {
  await link("browser_navigate", 52, { url: `${origin}/form` });
  // 经 Electron 的 debugger 传回的对象键按字母序（Chromium 内部的有序字典），按 JSON 语义比较。
  const object = valueOf(await link("browser_evaluate", 52, { expression: "({ title: document.title, n: [1, 2].length })" }));
  expect(object).toMatchObject({ truncated: false, error: null, dialog: null });
  expect(JSON.parse(object.value as string)).toEqual({ title: "Form", n: 2 });
  expect(valueOf(await link("browser_evaluate", 52, { expression: "new Promise((resolve) => setTimeout(() => resolve('later'), 50))" }))).toMatchObject({ value: "\"later\"" });
  expect(valueOf(await link("browser_evaluate", 52, { expression: "undefined" }))).toMatchObject({ value: "undefined" });
  const failed = valueOf(await link("browser_evaluate", 52, { expression: "missingThing.prop" }));
  expect(failed).toMatchObject({ value: null, dialog: null });
  expect(String(failed.error)).toContain("ReferenceError");
  // 抛出原始值（没有 Error 的描述）时报出值本身。
  expect(String(valueOf(await link("browser_evaluate", 52, { expression: "Promise.reject('nope')" })).error)).toContain('"nope"');
  const paused = valueOf(await link("browser_evaluate", 52, { expression: "document.title = 'answered:' + confirm('Proceed?')" }));
  expect(paused).toMatchObject({ value: null, error: null, dialog: { type: "confirm", message: "Proceed?" } });
  // 弹窗开着时再执行脚本：脚本根本没跑，整次失败，不能把这个弹窗算到新脚本头上。
  expect(await link("browser_evaluate", 52, { expression: "1" })).toMatchObject({ ok: false, code: "DIALOG_OPEN" });
  const answered = observedValueOf(await link("browser_act", 52, { actions: [{ type: "dialog", accept: true, id: (paused.dialog as { id: number }).id }] }));
  expect(answered).toMatchObject({ execution: { steps: Array(1).fill({ status: "done" }), interruption: null }, dialog: null });
  await expect.poll(async () => valueOf(await link("browser_evaluate", 52, { expression: "document.title" })).value).toBe("\"answered:true\"");
  // 只在等一个不落定的 Promise 时主线程空闲：超时后不能发打断（会误杀页面接下来执行的脚本），页面照常运转。
  await link("browser_evaluate", 52, { expression: "window.ticks = 0; setInterval(() => window.ticks++, 20); 0" });
  const waited = valueOf(await link("browser_evaluate", 52, { expression: "new Promise(() => {})" }));
  expect(String(waited.error)).toContain("waiting on a Promise");
  expect(await link("browser_evaluate", 52, { expression: "window.ticks" })).toMatchObject({ ok: false, code: "OPERATION_UNKNOWN" });
  // 未落定的脚本不再复用该标签执行新脚本；用户仍能关闭它并恢复。
  valueOf(await link("browser_tabs", 52, { action: "close" }));
  await link("browser_navigate", 52, { url: `${origin}/form` });
  // 转 JSON 卡住（getter 永不返回）同样被打断，标签还能接着用。
  const getter = valueOf(await link("browser_evaluate", 52, { expression: "({ get x() { while (true) {} } })" }));
  expect(String(getter.error)).toContain("was stopped");
  expect(valueOf(await link("browser_evaluate", 52, { expression: "2 + 2" })).value).toBe("4");
  // 死循环超时后被打断：标签还能接着用，不会一直卡在占满的主线程上。
  const looped = valueOf(await link("browser_evaluate", 52, { expression: "while (true) {}" }));
  expect(String(looped.error)).toContain("was stopped");
  expect(valueOf(await link("browser_evaluate", 52, { expression: "1 + 1" })).value).toBe("2");
  // 标签在执行途中关掉：以 TAB_NOT_FOUND 结束，不挂到时限、也不报成宿主内部错误。
  const hanging = link("browser_evaluate", 52, { expression: "new Promise(() => {})" });
  valueOf(await link("browser_tabs", 52, { action: "close" }));
  expect(await hanging).toMatchObject({ ok: false, code: "TAB_NOT_FOUND" });
});

// 目的：测试响应式与深浅色；潜在缺陷：模拟只改一半（视口变了深浅色没变）、导航后丢失，或面板摆放没跟上新长宽比。
test("emulates a viewport and colour scheme before loading, and keeps them across navigations", async () => {
  // 手机布局下，没声明 viewport meta 的页面按 980px 的桌面宽度排版（与真实手机一致），所以用声明了的页面。
  // 先挂到面板上（占位 800×800）：改视口后视图要按新长宽比重新摆放。
  const opened = valueOf(await link("browser_navigate", 53, { url: `${origin}/responsive` }));
  const placed = () => app.evaluate((_electron, tabId) => {
    type Harness = { host: { tabs: Map<string, { tab: { view: Electron.WebContentsView } }> } };
    return (globalThis as unknown as { browserHarness: Harness }).browserHarness.host.tabs.get(tabId)!.tab.view.getBounds();
  }, opened.tab_id as string);
  await app.evaluate((_electron, tabId) => {
    (globalThis as unknown as { browserHarness: { host: { place(tabId: string, rect: unknown): void } } }).browserHarness.host.place(tabId, { x: 0, y: 0, width: 800, height: 800 });
  }, opened.tab_id as string);
  // 默认跟随面板：停稳后铺满占位区域。
  await expect.poll(placed).toEqual({ x: 0, y: 0, width: 800, height: 800 });
  const page = valueOf(await link("browser_navigate", 53, { url: `${origin}/responsive`, viewport: { width: 390, height: 844, mobile: true }, color_scheme: "dark" }));
  expect(page.emulation).toEqual({ width: 390, height: 844, mobile: true, color_scheme: "dark", follows_panel: false });
  // 390×844 放进 800×800：高度顶满，宽 370，水平居中。
  await expect.poll(placed).toEqual({ x: 215, y: 0, width: 370, height: 800 });
  const probe = "[innerWidth, matchMedia('(prefers-color-scheme: dark)').matches, navigator.maxTouchPoints > 0]";
  expect(valueOf(await link("browser_evaluate", 53, { expression: probe })).value).toBe("[390,true,true]");
  await link("browser_navigate", 53, { url: `${origin}/responsive?again` });
  expect(valueOf(await link("browser_evaluate", 53, { expression: probe })).value).toBe("[390,true,true]");
  const shot = await call("screenshot", { sessionId: 53, fullPage: false });
  const size = await app.evaluate(({ nativeImage }, image) => nativeImage.createFromDataURL(image).getSize(), (shot as unknown as { value: { image: string } }).value.image);
  expect(size).toEqual({ width: 390, height: 844 });
  await app.evaluate((_electron, tabId) => {
    (globalThis as unknown as { browserHarness: { host: { place(tabId: string, rect: unknown): void } } }).browserHarness.host.place(tabId, null);
  }, opened.tab_id as string);
  const reset = valueOf(await link("browser_navigate", 53, { action: "reload", viewport: { width: 1280, height: 800 }, color_scheme: "auto" }));
  expect(reset.emulation).toEqual({ width: 1280, height: 800, mobile: false, color_scheme: null, follows_panel: false });
  // 不在面板上时，视图随生效的视口改尺寸（合成输入要落在视图之内）。
  expect(await placed()).toEqual({ x: 0, y: 0, width: 1280, height: 800 });
  expect(valueOf(await link("browser_evaluate", 53, { expression: "[innerWidth, navigator.maxTouchPoints > 0]" })).value).toBe("[1280,false]");
});

// 目的：不靠点击的动作（悬停、拖放、滚入视野、元素截图）也能用 ref 指到非交互元素；潜在缺陷：只靠脚本响应的
// `<div>` 折叠后只剩文字、标题与图片不带 ref，模型只能先截图量坐标。
test("addresses non-interactive elements by ref for hover, drag, scroll and element screenshots", async () => {
  const page = pageOf(await call("navigate", { sessionId: 80, target: { url: `${origin}/addressing` }, context: context(roomy) }));
  const hover = refOf(page.snapshot, "text", "Hover me");
  const card = refOf(page.snapshot, "text", "Card A");
  const lane = refOf(page.snapshot, "heading", "Lane B");
  const far = refOf(page.snapshot, "heading", "Far heading");
  const logo = refOf(page.snapshot, "image", "Logo");

  expect(pageOf(await call("act", { sessionId: 80, actions: [{ type: "hover", target: { ref: hover } }] }))).toMatchObject({ execution: { interruption: null }, title: "hovered" });
  expect(pageOf(await call("act", { sessionId: 80, actions: [{ type: "drag", start: { ref: card }, end: { ref: lane } }] }))).toMatchObject({ execution: { interruption: null }, title: "dropped card" });

  const scrolled = pageOf(await call("act", { sessionId: 80, actions: [{ type: "scroll", ref: far }] })) as ActPage;
  expect(scrolled.execution.interruption).toBeNull();
  expect(pageOf(await call("snapshot", { sessionId: 80, view: { scope: "viewport" } })).snapshot).toContain("Far heading");

  const shot = await call("screenshot", { sessionId: 80, fullPage: false, ref: logo });
  expect(shot.ok, JSON.stringify(shot).slice(0, 300)).toBe(true);
});

// 目的：只读内容时拿到小得多的正文；潜在缺陷：行内元素把段落拆碎、按钮与隐藏内容混进正文、iframe 的内容丢失或挪到页尾，
// 或读了正文之后 act 的增量失去比对基准（正文没给 ref，不能当成交付过的大纲）。
test("reads the page as text with paragraphs, lists and frame content in place, without refs", async () => {
  const page = valueOf(await link("browser_navigate", 81, { url: `${origin}/reading` }));
  const mark = refOf(page.snapshot as string, "button", "Mark");
  const text = valueOf(await link("browser_snapshot", 81, { format: "text" })).snapshot as string;
  expect(text.split("\n")).toEqual([
    "# Web browser",
    "A web browser, see Safari.",
    "- First item",
    "- Second item",
    "Todo",
    "Inside frame text",
    "After frame",
  ]);
  const found = valueOf(await link("browser_snapshot", 81, { format: "text", find: "second item" })).snapshot as string;
  expect(found.split("\n").slice(1)).toEqual(["# Web browser", "- Second item"]);

  const changed = observedValueOf(await link("browser_act", 81, { actions: [{ type: "click", ref: mark }] })).snapshot as string;
  expect(changed).toMatch(/^\(changes since this tab's last browser result: 1 new or changed, 0 removed;/);
  expect(changed).toContain('"Done"');
});

// 目的：「看起来可点」的无语义元素也能被 Agent 指定，链接带地址；潜在缺陷：`<div onclick>` 被当成容器折叠掉，模型读得到
// 文字却点不到；cursor 继承让卡片里每一层都拿到 ref。
test("gives refs to elements that only look clickable, once per card, and shows link addresses", async () => {
  const page = pageOf(await call("navigate", { sessionId: 60, target: { url: `${origin}/clickable` }, context: context(roomy) }));
  const card = page.snapshot.match(/generic \[ref=(e\d+)\] \[cursor=pointer\]\n\s+- text "Open card/)?.[1];
  expect(card, page.snapshot).toBeDefined();
  expect(page.snapshot.match(/\[cursor=pointer\]/g)).toHaveLength(1);
  expect(page.snapshot).toMatch(/link "Next" \[ref=e\d+\] url="\/second\?q=1"/);
  expect(page.snapshot).toContain('url="https://example.com/x"');
  const clicked = pageOf(await call("act", { sessionId: 60, actions: [clickOn(card!)] }));
  expect(clicked.title).toBe("card");
});

// 目的：快照里没有 ref 的地方（画布、拖放区）也能用坐标操作，右键、双击、拖放与真实输入一致；潜在缺陷：右键不触发
// contextmenu、双击只触发 click、合成的拖动不触发 HTML5 drop。
test("clicks, double clicks and drags at viewport coordinates", async () => {
  valueOf(await link("browser_navigate", 61, { url: `${origin}/pointer` }));
  const act = async (action: Record<string, unknown>) => observedValueOf(await link("browser_act", 61, { actions: [action] }));
  expect(await act({ type: "click", x: 120, y: 60, button: "right" })).toMatchObject({ execution: { interruption: null }, title: "menu 120,60" });
  expect(await act({ type: "click", x: 10, y: 10, click_count: 2, modifiers: ["Shift"] })).toMatchObject({ execution: { interruption: null }, title: "double true" });
  expect(await act({ type: "drag", start: { x: 50, y: 320 }, end: { x: 350, y: 320 } })).toMatchObject({ execution: { interruption: null }, title: "dropped a" });
  expect(await act({ type: "hover", x: 5000, y: 10 })).toMatchObject({ execution: { interruption: { code: "OUT_OF_VIEWPORT" } } });

  // 挂在面板上、缩放显示时也要落在终点（真实应用验收发现：拖放事件按视图坐标发会落到一半处）。
  valueOf(await link("browser_navigate", 61, { action: "reload" }));
  await app.evaluate((_electron, tab) => {
    const { host } = (globalThis as unknown as { browserHarness: { host: { place(tab: string, box: object): void } } }).browserHarness;
    host.place(tab, { x: 0, y: 0, width: 640, height: 400 });
  }, (await act({ type: "hover", x: 1, y: 1 })).tab_id as string);
  expect(await act({ type: "drag", start: { x: 50, y: 320 }, end: { x: 350, y: 320 } })).toMatchObject({ execution: { interruption: null }, title: "dropped a" });
});

// 目的：宽表格、看板能横着滚；潜在缺陷：左右被当成上下、滚了外层整页，或滚到头时空转不报。
test("scrolls a wide area sideways and reports its edges", async () => {
  const page = valueOf(await link("browser_navigate", 73, { url: `${origin}/wide-table` }));
  const cell = refOf(page.snapshot as string, "button", "Col 1");
  const scrollLeft = async () => Number(JSON.parse(valueOf(await link("browser_evaluate", 73, { expression: "document.getElementById('grid').scrollLeft" })).value as string));
  expect(observedValueOf(await link("browser_act", 73, { actions: [{ type: "scroll", direction: "right", ref: cell }] }))).toMatchObject({ execution: { interruption: null } });
  expect(await scrollLeft()).toBeGreaterThan(0);
  expect(valueOf(await link("browser_evaluate", 73, { expression: "scrollY" })).value).toBe("0");
  await link("browser_act", 73, { actions: [{ type: "scroll", direction: "left", ref: cell }] });
  expect(await scrollLeft()).toBe(0);
  expect(observedValueOf(await link("browser_act", 73, { actions: [{ type: "scroll", direction: "left", ref: cell }] })))
    .toMatchObject({ execution: { interruption: { code: "SCROLL_END", message: "this area is already at the left edge" } } });

  await link("browser_navigate", 73, { url: `${origin}/locked` });
  expect(observedValueOf(await link("browser_act", 73, { actions: [{ type: "scroll", direction: "right" }] })))
    .toMatchObject({ execution: { interruption: { code: "SCROLL_END", message: "the page cannot scroll sideways (no scrollable area)" } } });
});

// 目的：测连点要真的连着点；潜在缺陷：连点被浏览器当成双击、提交后禁用的按钮仍被多点一次，或三击选不中整段。
test("repeats separate clicks without pause, keeps double clicks distinct, and triple-clicks a paragraph", async () => {
  const page = valueOf(await link("browser_navigate", 74, { url: `${origin}/clicks` }));
  // 返回值是 JSON 编码过的；页面里先 stringify 成字符串，这里要解两次。
  const counts = async () => JSON.parse(JSON.parse(valueOf(await link("browser_evaluate", 74, { expression: "JSON.stringify({ c: window.c || 0, d: window.d || 0, orders: window.orders || 0 })" })).value as string));
  const tap = refOf(page.snapshot as string, "button", "Tap");
  await link("browser_act", 74, { actions: [{ type: "click", ref: tap, repeat: 2 }] });
  expect(await counts()).toMatchObject({ c: 2, d: 0 });
  await link("browser_act", 74, { actions: [{ type: "click", ref: tap, click_count: 2 }] });
  expect(await counts()).toMatchObject({ c: 4, d: 1 });
  await link("browser_act", 74, { actions: [{ type: "click", ref: refOf(page.snapshot as string, "button", "Place order"), repeat: 3 }] });
  expect(await counts()).toMatchObject({ orders: 1 });

  const box = JSON.parse(valueOf(await link("browser_evaluate", 74, { expression: "(() => { const r = document.getElementById('para').getBoundingClientRect(); return { x: r.x + 10, y: r.y + r.height / 2 }; })()" })).value as string);
  await link("browser_act", 74, { actions: [{ type: "click", x: box.x, y: box.y, click_count: 3 }] });
  expect(JSON.parse(valueOf(await link("browser_evaluate", 74, { expression: "getSelection().toString().trim()" })).value as string)).toBe("Alpha beta gamma.");
});

// 目的：按键盘事件工作的控件（自动补全、验证码格子）收得到每个按键；潜在缺陷：一次写入只触发 input，keyup 一个都没有；
// 中文等键盘上没有的字符逐键时丢掉或变成别的字。
test("types key by key so the page sees a key event per character", async () => {
  const page = valueOf(await link("browser_navigate", 62, { url: `${origin}/keys` }));
  const field = refOf(page.snapshot as string, "textbox", "Code");
  const typed = observedValueOf(await link("browser_act", 62, { actions: [{ type: "type", ref: field, text: "a1中", key_by_key: true }] }));
  expect(typed).toMatchObject({ execution: { interruption: null }, title: "3 a1中" });
  // 连按：一个动作里按 3 次，页面收到 3 个 keyup。
  const pressed = observedValueOf(await link("browser_act", 62, { actions: [{ type: "press", key: "ArrowLeft", ref: field, repeat: 3 }] }));
  expect(pressed).toMatchObject({ execution: { interruption: null }, title: "6 a1中" });
});

// 目的：iframe 里的元素也能看到、能操作（同源与跨站的跨进程 iframe）；潜在缺陷：只读主框架的树，嵌入的表单看不见；
// 跨进程框架的节点 id 与主框架重号而点错元素，或框架内坐标当主视口坐标点空（iframe 在首屏之下，要先滚入视野）。
test("reads and acts inside same-origin and cross-site iframes", async () => {
  const page = valueOf(await link("browser_navigate", 63, { url: `${origin}/frames` }));
  const snapshot = page.snapshot as string;
  expect(snapshot).toMatch(/- iframe "Same"\n\s+- button "In same" \[ref=e\d+\]/);
  expect(snapshot).toMatch(/- iframe "Cross"\n\s+- textbox "Note" \[ref=e\d+\]/);
  expect(page.frames).toBe(0);
  const act = async (actions: Record<string, unknown>[]) => observedValueOf(await link("browser_act", 63, { actions }));
  expect(await act([{ type: "click", ref: refOf(snapshot, "button", "In same") }])).toMatchObject({ execution: { interruption: null }, title: "same clicked" });
  const sent = await act([
    { type: "type", ref: refOf(snapshot, "textbox", "Note"), text: "hi from frame" },
    { type: "click", ref: refOf(snapshot, "button", "Send") },
  ]);
  expect(sent).toMatchObject({ execution: { interruption: null }, title: "got hi from frame" });
  // 跨进程框架里的选文件框同样交给 upload，不弹系统选择框。
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "cosir-upload-")), "frame.txt");
  fs.writeFileSync(file, "x");
  const attached = await act([{ type: "click", ref: refOf(snapshot, "button", "Attach") }, { type: "upload", paths: [file] }]);
  expect(attached).toMatchObject({ execution: { interruption: null }, title: "got file frame.txt" });
});

// 目的：脚本能拿快照里的元素执行，跨进程 iframe 里的也够得着，执行期间的 console 随结果交回；潜在缺陷：求值仍在主框架、
// 读不到跨站框架，包装后的语法错误变成宿主故障，同步 console.log 在结果返回时还没进标签日志。
test("evaluates on a ref inside iframes and returns the console of the call", async () => {
  const snapshot = valueOf(await link("browser_navigate", 82, { url: `${origin}/frames` })).snapshot as string;
  const evaluate = async (args: Record<string, unknown>) => valueOf(await link("browser_evaluate", 82, args));
  expect((await evaluate({ expression: "el.textContent", ref: refOf(snapshot, "button", "In same") })).value).toBe('"In same"');
  // 跨站框架在另一个进程：脚本在它自己的文档里执行，主机名是 localhost 而不是主框架的 127.0.0.1。
  const cross = await evaluate({ expression: "[location.hostname, this.getAttribute('aria-label')]", ref: refOf(snapshot, "textbox", "Note") });
  expect(cross.value).toBe('["localhost","Note"]');
  const broken = await evaluate({ expression: "el.value )", ref: refOf(snapshot, "textbox", "Note") });
  expect(broken).toMatchObject({ value: null, error: expect.stringContaining("SyntaxError") });
  expect(await link("browser_evaluate", 82, { expression: "el", ref: "e99999" })).toMatchObject({ ok: false, code: "REF_STALE" });

  const printed = await evaluate({ expression: "(console.log('from script', 1), console.error('bad'), 42)" });
  expect(printed.value).toBe("42");
  const logged = printed.console as { entries: { level: string; text: string }[]; next: number };
  expect(logged.entries.map(({ level, text }) => [level, text])).toEqual(expect.arrayContaining([["info", "from script 1"], ["error", "bad"]]));
  // 游标接得上 browser_logs：之后才打出的从这里读得到，之前的不再重复。
  await evaluate({ expression: "setTimeout(() => console.log('later'), 0)" });
  await expect.poll(async () => (valueOf(await link("browser_logs", 82, { kind: "console", since: logged.next })).entries as { text: string }[]).map(({ text }) => text))
    .toContain("later");
  await app.evaluate(() => {
    (globalThis as unknown as { browserHarness: { host: { dropSessions(ids: number[]): void } } }).browserHarness.host.dropSessions([82]);
  });
});

// 目的：长页面上只读屏幕上的部分或按关键词找；潜在缺陷：几何按 CSS 像素算（Retina 上差一倍）、忘了减滚动，列出的是
// 另一块区域；固定定位的页头滚动后丢掉；iframe 里的内容滚到眼前也不算在视口里。
test("reads only the viewport or the lines matching a query", async () => {
  valueOf(await link("browser_navigate", 64, { url: `${origin}/viewport` }));
  const viewport = async () => valueOf(await link("browser_snapshot", 64, { scope: "viewport" })).snapshot as string;
  const top = await viewport();
  expect(top).toContain('button "Fixed menu"');
  expect(top).toContain('button "Row 1"');
  expect(top).not.toContain('button "Row 20"');
  expect(top).not.toContain("In same");

  valueOf(await link("browser_evaluate", 64, { expression: "scrollTo(0, document.body.scrollHeight)" }));
  const bottom = await viewport();
  expect(bottom).toContain('button "Fixed menu"');
  expect(bottom).toContain('button "Row 60"');
  expect(bottom).toContain('button "In same"');
  expect(bottom).not.toContain('button "Row 1"');

  const found = valueOf(await link("browser_snapshot", 64, { find: "row 3" })).snapshot as string;
  expect(found).toMatch(/^\(showing lines matching "row 3"/);
  expect(found).toContain('button "Row 3"');
  expect(found).toContain('button "Row 39"');
  expect(found).not.toContain("Fixed menu");
});

// 目的：act 之后只回传变化，省上下文；潜在缺陷：每步都回传整页（长页面几步就占满上下文），或换了页面还给增量、
// 模型拿不到新页面的 ref。
test("returns only what changed after an action, and the whole page after it navigates", async () => {
  const page = valueOf(await link("browser_navigate", 65, { url: `${origin}/counter` }));
  const add = refOf(page.snapshot as string, "button", "Add");
  const changed = observedValueOf(await link("browser_act", 65, { actions: [{ type: "click", ref: add }] })).snapshot as string;
  expect(changed).toMatch(/^\(changes since this tab's last browser result: 1 new or changed, 0 removed;/);
  expect(changed).toMatch(/text "1" \[ref=e\d+\] \[changed\]/);
  expect(changed).not.toContain("Item 1");
  const still = observedValueOf(await link("browser_act", 65, { actions: [{ type: "hover", ref: add }] })).snapshot as string;
  expect(still).toBe("(nothing on the page changed since this tab's last browser result)");
  const moved = observedValueOf(await link("browser_act", 65, { actions: [{ type: "click", ref: refOf(page.snapshot as string, "link", "Elsewhere") }] }));
  expect(moved).toMatchObject({ title: "Clickable" });
  expect(moved.snapshot as string).not.toContain("changes since");
  expect(moved.snapshot as string).toContain("[cursor=pointer]");
});

// 目的：ref 覆盖不到的画布也能截一块放大看；潜在缺陷：区域没加滚动截到别处、小区域不放大，或越界时静默裁剪。
test("captures a region of the viewport, enlarging small ones, and rejects one reaching outside", async () => {
  await link("browser_navigate", 72, { url: `${origin}/chart` });
  // 画布在首屏之下：先滚到它，区域按滚动后的视口坐标给。
  await link("browser_evaluate", 72, { expression: "window.scrollTo(0, 1000)" });
  const pixelAt = (image: string, x: number, y: number) => app.evaluate(({ nativeImage }, { data, x, y }) => {
    const picture = nativeImage.createFromDataURL(data);
    const { width } = picture.getSize();
    const bitmap = picture.toBitmap();
    const at = (y * width + x) * 4;
    return { blue: bitmap[at], green: bitmap[at + 1], red: bitmap[at + 2] };
  }, { data: image, x, y });
  const sizeOf = (image: string) => app.evaluate(({ nativeImage }, data) => nativeImage.createFromDataURL(data).getSize(), image);
  const region = async (box: { x: number; y: number; width: number; height: number }) => valueOf(await link("browser_screenshot", 72, { region: box })).image as string;

  const red = await region({ x: 20, y: 20, width: 100, height: 50 });
  // 较短边 50 放大到 160：3.2 倍。
  expect(await sizeOf(red)).toEqual({ width: 320, height: 160 });
  const redPixel = await pixelAt(red, 10, 10);
  expect(redPixel.red).toBeGreaterThan(200);
  expect(redPixel.blue).toBeLessThan(60);
  const blue = await region({ x: 250, y: 20, width: 100, height: 50 });
  const bluePixel = await pixelAt(blue, 10, 10);
  expect(bluePixel.blue).toBeGreaterThan(200);
  // 判据是「截到的是蓝块不是红块」（红块的红色 > 200）：Chromium 156 的 JPEG 在纯蓝上红色约 65（实测），留出编码偏移。
  expect(bluePixel.red).toBeLessThan(100);
  expect(await link("browser_screenshot", 72, { region: { x: 1200, y: 0, width: 500, height: 10 } })).toMatchObject({ ok: false, code: "OUT_OF_VIEWPORT" });
});

// 目的：只关心一个元素时截那个元素，图更小更清楚；潜在缺陷：截区没加滚动、跨进程 iframe 没加框架偏移而截到别处，
// 小图标按原尺寸截看不清，或元素已不在时截了整个视口。
test("captures a single element, enlarging small ones, also inside a cross-site iframe", async () => {
  const page = valueOf(await link("browser_navigate", 66, { url: `${origin}/frames` }));
  const sizeOf = (image: string) => app.evaluate(({ nativeImage }, data) => nativeImage.createFromDataURL(data).getSize(), image);
  const shot = async (ref: string) => sizeOf(valueOf(await link("browser_screenshot", 66, { ref })).image as string);
  // 小按钮（加上边距约 75×37）放大到较短边 160 像素，至多 4 倍；跨进程 iframe 在首屏之下，先滚入视野再截。
  const small = await shot(refOf(page.snapshot as string, "button", "In same"));
  expect(Math.min(small.width, small.height)).toBeGreaterThan(120);
  expect(small.width).toBeLessThan(1280);
  const inFrame = await shot(refOf(page.snapshot as string, "button", "Send"));
  expect(inFrame.width).toBeLessThan(1280);
  expect(await link("browser_screenshot", 66, { ref: "e9999" })).toMatchObject({ ok: false, code: "REF_STALE" });
});

// 目的：跨站 iframe 滚到眼前时，「只看视口」要列出它里面的元素；潜在缺陷：跨进程框架的布局在子会话里，可见区域没从
// 它的 iframe 元素推过去（或没加上框架自己的坐标系），框架明明在屏幕上，里面的内容却被当成看不见。
test("lists a cross-site iframe's contents in the viewport once it is scrolled into view", async () => {
  valueOf(await link("browser_navigate", 67, { url: `${origin}/frames` }));
  const viewport = async () => valueOf(await link("browser_snapshot", 67, { scope: "viewport" })).snapshot as string;
  const top = await viewport();
  expect(top).toContain("Top of the page");
  expect(top).not.toContain('textbox "Note"');

  valueOf(await link("browser_evaluate", 67, { expression: "document.getElementById('cross').scrollIntoView()" }));
  const scrolled = await viewport();
  expect(scrolled).toMatch(/- iframe "Cross"\n\s+- textbox "Note" \[ref=e\d+\]/);
  expect(scrolled).toContain('button "Send"');
  expect(scrolled).not.toContain("Top of the page");
});

// 目的：元素藏起来后再点，报的是「看不见」而不是别的；潜在缺陷：CDP 对没有布局的节点的报错文案变了，被当成普通失败。
test("reports a hidden element as not interactable", async () => {
  const page = valueOf(await link("browser_navigate", 68, { url: `${origin}/act` }));
  const button = refOf(page.snapshot as string, "button", "Search");
  valueOf(await link("browser_evaluate", 68, { expression: "document.querySelectorAll('button').forEach((b) => { if (b.textContent.includes('Search')) b.style.display = 'none'; })" }));
  const clicked = observedValueOf(await link("browser_act", 68, { actions: [{ type: "click", ref: button }] }));
  expect(clicked).toMatchObject({ execution: { interruption: { code: "NOT_INTERACTABLE" } } });
});

// 目的：截图上的坐标在手机模拟下也点得准；潜在缺陷：没写 viewport 声明的网页按 980 宽排版、缩小显示，截图是 980 宽，
// 越界检查却按模拟的 390 宽判断，照截图给的坐标被拒（实测）。
test("accepts screenshot coordinates on a page laid out wider than the emulated phone", async () => {
  valueOf(await link("browser_navigate", 69, { url: `${origin}/wide`, viewport: { width: 390, height: 844, mobile: true } }));
  const shot = valueOf(await link("browser_screenshot", 69, {}));
  const size = await app.evaluate(({ nativeImage }, data) => nativeImage.createFromDataURL(data).getSize(), shot.image as string);
  expect(size.width).toBe(980);
  const clicked = observedValueOf(await link("browser_act", 69, { actions: [{ type: "click", x: 700, y: 350 }] }));
  expect(clicked).toMatchObject({ execution: { interruption: null }, title: "hit" });
});

