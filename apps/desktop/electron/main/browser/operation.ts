import type { BrowserTab } from "./browser-tab";
import type { SendOptions } from "./cdp-session";
import { browserError } from "./errors";
import { HostMethodError } from "../host-link/method-registry";
import { readGeometry } from "./page-geometry";
import type { PageNode } from "./ref-registry";
import type { Box } from "./input/element";
import { logDesktopEvent } from "../desktop-log";

export type FileChooser = { node: PageNode; multiple: boolean };
export type OperationState = "running" | "stopping" | "unknown";
type Release = {
  method: string;
  params: Record<string, unknown>;
  document: number;
  confirmed: boolean;
  /** 释放命令已派发；派发前被闸门拒绝时为 false。 */
  dispatched: boolean;
};

/**
 * 动作在派发过命令之后仍能确定页面没有任何改变（例如页面函数报告「已经到底」）：结算为 `failed`，
 * 而不是「可能已生效」的 `unknown`。由动作模块在页面函数结果证明无副作用时抛出。
 */
export class NoEffectError extends HostMethodError {}

export function certainNoEffect(error: HostMethodError): NoEffectError {
  return new NoEffectError(error.code, error.message);
}
export const OPERATION_DRAIN_MS = 1_000;

/**
 * 标签的一次修改操作。请求停止等待与 Chromium 命令完成是两件事：pending 只追踪原始命令，
 * 标签直到命令和输入释放都收敛才交出槽位。无法确认的输入保留 unknown，关闭标签可终止。
 * 不排队、不重放、不持久化。输入模块直接使用本类，所有普通命令在同一出口检查取消。
 */
export class BrowserOperation {
  readonly controller = new AbortController();
  readonly signal: AbortSignal;
  state: OperationState = "running";
  private readonly pending = new Set<Promise<unknown>>();
  private held: Release | null = null;
  private unsafe = false;
  private effectDepth = 0;
  effectStarted = false;
  private done: Promise<void> | null = null;
  /** 渲染进程没了、已当场落定（`rendererGone`）：之后的收尾什么也不做。 */
  private gone = false;
  /**
   * 这一步开始时标签日志的下一个序号：落定只等它之后发出的数据请求（`BrowserTab.settle`）。每一步（`beginStep`）刷新，
   * 动作序列里每个动作只等自己带来的请求；导航只有一步，就是操作开始时。
   */
  requestsFrom: number;

  constructor(readonly tab: BrowserTab, signal: AbortSignal) {
    this.requestsFrom = tab.log.nextSeq;
    this.signal = AbortSignal.any([signal, this.controller.signal]);
    this.signal.addEventListener("abort", () => this.change("stopping"), { once: true });
    this.record("browser_operation_started");
  }

  /** 每步结算独立；定位失败不能被前一步的副作用污染。 */
  beginStep(): void {
    this.effectStarted = false;
    this.requestsFrom = this.tab.log.nextSeq;
  }

  cdp = <T = unknown>(method: string, params: Record<string, unknown> = {}, options: SendOptions = {}): Promise<T> => {
    this.signal.throwIfAborted();
    return this.send<T>(method, params, { ...options, signal: this.signal });
  };

  private send<T>(method: string, params: Record<string, unknown>, options: SendOptions, issued?: (raw: Promise<unknown>) => void): Promise<T> {
    // Electron 可在 sendCommand 返回前同步派发 before-input-event，来源窗口必须先登记。
    return this.tab.session.send<T>(method, params, { ...options, onDispatch: () => {
      if (this.effectDepth || method === "Input.dispatchKeyEvent" || method === "Input.dispatchMouseEvent") this.tab.noteAgentInput(method);
    }, onCommand: (raw) => {
      if (this.effectDepth) this.effectStarted = true;
      this.track(raw);
      issued?.(raw);
    } });
  }

  /** 外层 API 和组件后台同步同样登记真实完成，不能只追踪输入模块直接发出的命令。 */
  track(raw: Promise<unknown>): void {
    this.pending.add(raw);
    raw.then(() => this.pending.delete(raw), () => this.pending.delete(raw));
  }

  /**
   * 包住可能改变页面或输入状态的命令。`effect()` 内只允许这类命令：只读探测（`DOM.resolveNode`、
   * `DOM.getBoxModel`、只读页面函数等）必须在 effect 外发，否则「确定没生效」会被误记成可能已生效。
   * 副作用必须在取消检查之后才标记为可能生效。
   */
  async effect<T>(run: () => Promise<T>): Promise<T> {
    this.signal.throwIfAborted();
    this.effectDepth++;
    try { return await run(); } finally { this.effectDepth--; }
  }

  /** 按下、可选移动、释放是一单元；取消后只允许已确认且同文档的释放，不再派发后续业务输入。 */
  async inputUnit(method: string, down: Record<string, unknown>, up: Record<string, unknown>, body?: () => Promise<void>): Promise<void> {
    this.signal.throwIfAborted();
    const release: Release = { method, params: up, document: this.tab.documentGeneration, confirmed: false, dispatched: false };
    await this.effect(async () => {
      let completed = false;
      try {
        await this.send(method, down, { signal: this.signal }, (raw) => {
          this.held = release;
          raw.then(() => { release.confirmed = true; }, () => { this.unsafe = true; });
        });
        if (body) await body();
        completed = true;
      } finally {
        if (release.confirmed && (completed || this.pending.size === 0)) await this.release();
      }
    });
    this.signal.throwIfAborted();
  }

  /** 拖放拦截等浏览器进程设置的撤销不受业务取消阻断，仍追踪真实完成。 */
  cleanup(method: string, params: Record<string, unknown>): Promise<unknown> {
    return this.send(method, params, { browserSide: true });
  }

  private async release(): Promise<void> {
    const held = this.held;
    if (!held) return;
    if (!held.confirmed || held.document !== this.tab.documentGeneration || this.tab.contents.isDestroyed()) {
      this.held = null;
      this.unsafe = true;
      throw browserError("OPERATION_UNKNOWN", "cannot safely release input after the document changed");
    }
    await this.send(held.method, held.params, {}, (raw) => {
      held.dispatched = true;
      raw.then(
        () => { if (this.held === held) this.held = null; },
        () => {
          // 派发后被 Chromium 拒绝：不得重放，保留隔离态；派发前被闸门拒绝时 held 保留给弹窗答复后重试。
          this.unsafe = true;
          if (this.held === held) this.held = null;
        },
      );
    });
  }

  /** 有界等待只限制答复，不释放仍有命令的槽位；迟到命令完成后自动尝试安全收尾。 */
  async finish(): Promise<void> {
    if (!this.done) {
      const draining = this.drain();
      this.done = draining;
      void draining.finally(() => { if (this.done === draining) this.done = null; });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.done, new Promise<void>((resolve) => { timer = setTimeout(resolve, OPERATION_DRAIN_MS); })]);
    clearTimeout(timer);
    if (this.tab.operation === this) this.change("unknown");
  }

  /**
   * 渲染进程没了：进程里按住的输入、没完成的命令都随之消失，不会再有迟到的效果——而这些原始命令要到下一次导航才以
   * 「Target crashed」失败（实测），照常等它们，操作永远收不了尾，此后的修改（包括唯一的恢复办法导航）一律被拒。
   * 所以当场落定、交出槽位，不记成 `unknown`：没有需要隔离的输入状态了。这次调用由 CDP 闸门以 `PAGE_CRASHED`
   * 结束，动作有没有生效对 Agent 仍是未知，不重放。由标签在 `render-process-gone` 时调用。
   */
  rendererGone(): void {
    if (this.gone) return;
    this.gone = true;
    this.pending.clear();
    this.held = null;
    this.unsafe = false;
    this.record("browser_operation_renderer_gone");
    this.tab.operationSettled(this);
  }

  private async drain(): Promise<void> {
    if (this.gone) return;
    this.change("stopping");
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    if (this.held) {
      try { await this.release(); }
      catch (error) { logDesktopEvent("INFO", "browser", "browser_input_release_incomplete", { tab_id: this.tab.tabId }, error); }
    }
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    if (this.unsafe || this.held) { this.change("unknown"); return; }
    this.record("browser_operation_settled");
    this.tab.operationSettled(this);
  }

  /** 弹窗答复这个实际事件触发一次收尾，不轮询或重放业务命令。 */
  resumeCleanup(): void {
    if (this.gone || this.tab.operation !== this || this.unsafe || !this.held) return;
    if (this.done) { void this.done.then(() => this.resumeCleanup()); return; }
    if (this.state === "unknown") void this.finish();
  }

  /**
   * 宿主这边停下这次修改：`reason` 说明谁、为什么（「用户把标签导航走了」「标签被关了」），原样成为 `CANCELLED`
   * 的说明交给 Agent——同一个 `stop` 有多个来源，写死「the user stopped」会把关标签、删会话也说成用户停止。
   */
  stop(reason: string): void { this.controller.abort(browserError("CANCELLED", reason)); }
  private change(state: OperationState): void {
    if (this.state === state) return;
    this.state = state;
    this.record("browser_operation_state_changed");
    this.tab.operationChanged();
  }
  private record(event: string): void {
    logDesktopEvent("INFO", "browser", event, { session_id: this.tab.sessionId, tab_id: this.tab.tabId, state: this.state });
  }

  on<T>(method: string, handler: (params: T) => void): () => void { return this.tab.session.on(method, handler); }
  resolveRef(ref: string): PageNode { return this.tab.resolveRef(ref); }
  frameOffset(cdpSessionId: string | undefined) { return this.tab.frames.offset(cdpSessionId, this.cdp); }
  settle(): Promise<void> { return this.tab.settle(this); }
  mentions(text: string): Promise<boolean | null> { return this.tab.mentions(text); }
  geometry() { return readGeometry(this.cdp); }
  toInput(point: { x: number; y: number }) { return this.tab.emulation.toInput(point); }
  paused() { return this.tab.paused(); }
  dialog() { return this.tab.dialog; }
  answerDialog(id: number, answer: Parameters<BrowserTab["answerDialog"]>[1]): void { this.tab.answerDialog(id, answer, "agent"); }
  fileChooser() { return this.tab.fileChooser; }
  highlight(locate: () => Promise<Box>): Promise<void> { return this.tab.highlighter.show(locate); }
}
