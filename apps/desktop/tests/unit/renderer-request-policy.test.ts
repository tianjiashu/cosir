import { beforeEach, describe, expect, it, vi } from "vitest";

const { logDesktopEvent } = vi.hoisted(() => ({ logDesktopEvent: vi.fn() }));
vi.mock("@/electron/main/desktop-log", () => ({ logDesktopEvent }));

import { CAPABILITY_HEADER, RendererRequestPolicy } from "@/electron/main/renderer-request-policy";

const WINDOW = 7;
const identity = { baseUrl: "http://127.0.0.1:8765", token: "t", generation: 1 };
const policy = () => new RendererRequestPolicy(() => identity, () => WINDOW, "app://cosir");
let nextId = 100;
// 同一个 id 代表同一条请求（重定向），每次新请求取新 id。
const fromWindow = (url: string, id = nextId++) => ({
  id, url, webContentsId: WINDOW, frame: { url: "app://cosir/index.html", parent: null }, initiatorOrigin: "app://cosir",
});

beforeEach(() => logDesktopEvent.mockClear());

describe("RendererRequestPolicy", () => {
  // 目的：界面渲染模型写的内容不会连到公网；潜在缺陷：链接图标、Markdown 图片一显示就把主机名与参数交给对方站点。
  it("blocks the app's pages from reaching anything but loopback, and logs it", () => {
    const rules = policy();
    for (const url of ["https://x.attacker.example/favicon.ico", "http://192.168.1.2/a.png", "wss://example.com/s"]) {
      expect(rules.begin(fromWindow(url))).toBe(false);
    }
    expect(rules.begin({ id: 2, url: "https://example.com/a", webContentsId: 99 })).toBe(false);
    expect(logDesktopEvent).toHaveBeenCalledWith("WARNING", "renderer_request_policy", "renderer_outbound_blocked", { origin: "https://x.attacker.example" });
    for (const url of ["http://localhost:5173/src/main.tsx", "ws://localhost:5173/", "http://127.0.0.1:8765/health", "http://[::1]:9/"]) {
      expect(rules.begin(fromWindow(url))).toBe(true);
    }
  });

  // 目的：卡片能加载公共图表库、应用界面仍出不去；潜在缺陷：按地址放行，界面里模型写的内容也跟着能连这几个站点。
  it("lets only embedded frames reach the public libraries a widget may load", () => {
    const rules = policy();
    const library = "https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.min.js";
    const fromWidget = (url: string) => ({ ...fromWindow(url), frame: { url: "about:srcdoc", parent: { url: "app://cosir/" } }, initiatorOrigin: "null" });
    expect(rules.begin(fromWidget(library))).toBe(true);
    expect(rules.begin(fromWindow(library))).toBe(false);
    for (const url of ["https://evil.example/a.js", "http://cdn.jsdelivr.net/a.js", "https://cdn.jsdelivr.net.evil.example/a.js"]) {
      expect(rules.begin(fromWidget(url))).toBe(false);
    }
    // 卡片拿不到后端身份。
    expect(rules.begin(fromWidget("http://127.0.0.1:8765/sessions"))).toBe(false);
  });

  it("leaves the main process's own requests alone", () => {
    expect(policy().begin({ id: 3, url: "https://example.com/update" })).toBe(true);
  });

  // 目的：出站规则不改变后端身份；潜在缺陷：重定向跳出去或别的页面拿到 capability。
  it("still gives the backend capability only to the main window's direct requests", () => {
    const rules = policy();
    const request = fromWindow("http://127.0.0.1:8765/sessions", 4);
    expect(rules.begin(request)).toBe(true);
    expect(rules.headers(request, {})[CAPABILITY_HEADER]).toBe("t");
    expect(rules.begin({ ...request, url: "https://example.com/stolen" })).toBe(false);
  });

  // 目的：开发期界面从本机开发服务加载，窗口自己的首次导航也经过这里；潜在缺陷：那时页面地址还是空的，解析抛错使响应
  // 永远不被放行，窗口停在白屏。
  it("treats a window whose first page has not loaded yet as untrusted instead of throwing", () => {
    const devServer = "http://127.0.0.1:5173";
    const rules = new RendererRequestPolicy(() => identity, () => WINDOW, devServer);
    const loading = { webContentsId: WINDOW, frame: { url: "", parent: null } };
    const document = { ...loading, id: 5, url: `${devServer}/` };
    const html = { "Content-Type": ["text/html"] };
    expect(rules.begin(document)).toBe(true);
    expect(rules.headers(document, { Accept: "text/html" })).toEqual({ Accept: "text/html" });
    expect(rules.responseHeaders(document, 200, html)).toBe(html);
    // 没有页面就没有身份：后端与本机图片都不因此放行。
    expect(rules.begin({ ...loading, id: 6, url: `${identity.baseUrl}/sessions`, initiatorOrigin: devServer })).toBe(false);
    const png = { "Content-Type": ["image/png"] };
    expect(rules.responseHeaders({ ...loading, id: 7, url: `${devServer}/a.png`, initiatorOrigin: devServer }, 200, png)).toBe(png);
  });

  // 目的：本机网页的图片看得见就读得到（复制、另存、添加到对话）；潜在缺陷：开发服务不给跨源许可时图片动作全部失败，
  // 或放行过宽，内嵌的不可信页面、后端接口、非图片内容也能跨源读。
  describe("本机图片的跨源许可", () => {
    const IMAGE = "http://127.0.0.1:5173/plot.png";
    const png = { "Content-Type": ["image/png"] };
    const ALLOWED = { "access-control-allow-origin": ["*"] };

    it("主窗口读取本机图片与途中的跳转时放行，服务自己给的许可被换掉、不重复", () => {
      const rules = policy();
      expect(rules.responseHeaders(fromWindow(IMAGE), 200, png)).toEqual({ ...png, ...ALLOWED });
      expect(rules.responseHeaders(fromWindow(IMAGE), 302, { Location: ["/a.png"] })).toEqual({ Location: ["/a.png"], ...ALLOWED });
      expect(rules.responseHeaders(fromWindow(IMAGE), 200, { ...png, "Access-Control-Allow-Origin": ["http://localhost:3000"] })).toEqual({ ...png, ...ALLOWED });
    });

    it("非图片、后端、公网、内嵌页面与其他页面一律原样", () => {
      const rules = policy();
      const request = fromWindow(IMAGE);
      const json = { "Content-Type": ["application/json"] };
      expect(rules.responseHeaders(request, 200, json)).toBe(json);
      expect(rules.responseHeaders(fromWindow(`${identity.baseUrl}/attachments/a/content`), 200, png)).toBe(png);
      expect(rules.responseHeaders(fromWindow("https://example.com/a.png"), 200, png)).toBe(png);
      expect(rules.responseHeaders({ ...request, frame: { url: "app://cosir/", parent: {} } }, 200, png)).toBe(png);
      expect(rules.responseHeaders({ ...request, frame: { url: "http://127.0.0.1:5173/", parent: null } }, 200, png)).toBe(png);
      expect(rules.responseHeaders({ ...request, webContentsId: 99 }, 200, png)).toBe(png);
    });
  });
});
