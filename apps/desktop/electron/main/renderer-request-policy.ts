import type { Session, WebRequestFilter } from "electron";

import { isLoopbackHost } from "../shared/local-network-host";
import { logDesktopEvent } from "./desktop-log";

export const CAPABILITY_HEADER = "X-Cosir-Capability";
const ALLOW_ORIGIN_HEADER = "access-control-allow-origin";
export type BackendIdentity = { baseUrl: string; token: string; generation: number };
type RequestSource = { id: number; url: string; webContentsId?: number; frame?: { url: string; parent: unknown } | null; initiatorOrigin?: string };

/**
 * 应用界面所在会话的网络请求策略。Electron 每个会话的每种监听只能挂一个，所以几条规则都放在这里：
 *
 * - 出站：这个会话里的页面（主窗口、开发者工具）只能访问本机回环地址（后端、开发服务）。界面会渲染模型写的内容（链接、Markdown 图片），只要它能连公网，
 *   一显示就会把模型挑的主机名、路径交出去，站点还能看到本机 IP。界面本身没有正当的公网请求，所以一律拒绝、记日志，
 *   以后新加的远程资源也会在这里被拦下，而不是各界面自己设防。重定向会再经过这里，跳不出去。
 * - 读取本机图片：出站规则放行本机地址，`<img>` 因此能显示本机网页的图片；复制、另存、添加到对话还要读它的字节，而开发
 *   服务大多不给跨源许可，图看得见却读不到。主窗口顶层 frame 读取本机的图片响应时由这里补上许可，显示与读取是同一条
 *   规则。后端不在内（它自己管跨源），内嵌页面（HTML 预览等，内容不可信）与非图片响应不放行。
 * - 后端身份：只有主窗口顶层 frame 的直连后端请求带 capability，重定向不能提权。
 *
 * 主进程自己的请求没有 `webContentsId`，不受出站规则限制。
 */
export class RendererRequestPolicy {
  private readonly requests = new Map<number, number | null>();

  constructor(
    private readonly identity: () => BackendIdentity | null,
    private readonly windowId: () => number | undefined,
    private readonly appOrigin: string,
  ) {}

  private target(url: string, identity: BackendIdentity): boolean {
    const value = new URL(url);
    const base = new URL(identity.baseUrl);
    return ["http:", "ws:"].includes(value.protocol) && value.hostname === base.hostname && value.port === base.port;
  }

  /**
   * 请求是否由主窗口里已经打开的应用页面发出。窗口的首次导航也会走到这里：那时页面还没提交，frame 的地址是空串，没有
   * 身份可言，按不可信处理。不能让解析抛出：监听回调不应答，这个响应就一直挂着，窗口停在白屏。
   */
  private trusted(source: RequestSource): boolean {
    if (source.webContentsId !== this.windowId() || !source.frame || source.frame.parent !== null) return false;
    if (!URL.canParse(source.frame.url)) return false;
    const frame = new URL(source.frame.url);
    const origin = frame.protocol === "app:" ? `${frame.protocol}//${frame.host}` : frame.origin;
    return origin === this.appOrigin && source.initiatorOrigin === this.appOrigin;
  }

  private outboundAllowed(source: RequestSource): boolean {
    if (source.webContentsId === undefined) return true;
    const url = new URL(source.url);
    if (isLoopbackHost(url.hostname)) return true;
    logDesktopEvent("WARNING", "renderer_request_policy", "renderer_outbound_blocked", { origin: url.origin });
    return false;
  }

  begin(source: RequestSource): boolean {
    if (!this.outboundAllowed(source)) return false;
    const identity = this.identity();
    const target = identity !== null && this.target(source.url, identity);
    if (!this.requests.has(source.id)) {
      this.requests.set(source.id, target && this.trusted(source) ? identity.generation : null);
    } else if (!target) {
      this.requests.set(source.id, null);
    }
    return !target || (this.trusted(source) && this.requests.get(source.id) === identity.generation);
  }

  headers(source: RequestSource, supplied: Record<string, string>): Record<string, string> {
    const headers = Object.fromEntries(Object.entries(supplied).filter(([key]) => key.toLowerCase() !== CAPABILITY_HEADER.toLowerCase()));
    const identity = this.identity();
    if (identity && this.target(source.url, identity) && this.trusted(source) && this.requests.get(source.id) === identity.generation) {
      headers[CAPABILITY_HEADER] = identity.token;
    }
    return headers;
  }

  /**
   * 本机图片的响应头补上跨源许可；其余原样。跳转的响应也要放行，否则浏览器在跳转处就拦下，读不到最后的图片；跳出本机的
   * 下一跳仍被出站规则取消。用 `*`：读取不带凭据，跨源跳转之后请求的来源会变成 `null`，写成应用来源反而对不上。
   */
  responseHeaders(source: RequestSource, statusCode: number, supplied: Record<string, string[]> = {}): Record<string, string[]> {
    const identity = this.identity();
    if (!this.trusted(source) || !isLoopbackHost(new URL(source.url).hostname) || (identity && this.target(source.url, identity))) return supplied;
    const entries = Object.entries(supplied);
    const image = entries.some(([key, values]) => key.toLowerCase() === "content-type" && values.some((value) => /^image\//i.test(value)));
    if (!image && (statusCode < 300 || statusCode >= 400)) return supplied;
    return { ...Object.fromEntries(entries.filter(([key]) => key.toLowerCase() !== ALLOW_ORIGIN_HEADER)), [ALLOW_ORIGIN_HEADER]: ["*"] };
  }

  end(id: number): void { this.requests.delete(id); }

  install(session: Session): void {
    const filter: WebRequestFilter = { urls: ["http://*/*", "https://*/*", "ws://*/*", "wss://*/*"] };
    session.webRequest.onBeforeRequest(filter, (details, callback) => callback({ cancel: !this.begin(details) }));
    session.webRequest.onBeforeSendHeaders(filter, (details, callback) => callback({ requestHeaders: this.headers(details, details.requestHeaders) }));
    session.webRequest.onHeadersReceived(filter, (details, callback) => callback({ responseHeaders: this.responseHeaders(details, details.statusCode, details.responseHeaders) }));
    session.webRequest.onCompleted(filter, (details) => this.end(details.id));
    session.webRequest.onErrorOccurred(filter, (details) => this.end(details.id));
  }
}
