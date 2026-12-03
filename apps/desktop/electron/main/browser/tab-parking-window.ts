import { BrowserWindow, type WebContentsView } from "electron";

/**
 * 没摆上浏览器面板的标签视图停在这里：宿主自己的一个隐藏窗口，从不显示、不进任务栏、不可聚焦。
 *
 * 为什么不能让视图不挂任何窗口：Windows / Linux 上网页的合成器属于它所在的窗口，脱离窗口的视图不出帧，凡是要等一帧的
 * CDP 命令都不返回——截图（`PAGE_UNRESPONSIVE`）、滚轮、跨进程 iframe 里的点击与输入（实测；macOS 不受影响）。挂在
 * 隐藏窗口上就有合成器；隐藏窗口里的截图还要 `configureBrowserEngine` 开的 Chromium 特性。没上屏的标签
 * `requestAnimationFrame` 仍然停着（只有显示出来的窗口才出帧），与摘离窗口时相同。
 *
 * 窗口尺寸与视图无关：视图按视口大小（`TabEmulation.viewBounds`）超出窗口也照常排版与截图（实测）。窗口在第一个
 * 标签停进来时才建（`BrowserHost` 构造于 app 就绪之前），只建一次：被关掉以后（退出时 Electron 关闭全部窗口，或
 * `BrowserHost.closeAll`）不再重建、停靠什么也不做。退出时主窗口晚于它关闭，主窗口销毁会把面板上的标签停回来
 * （`BrowserHost.followRenderer`）；那时重建窗口，Electron 就因为又有了窗口而放弃退出（实测：退出卡住）。
 * 它不是界面窗口：给渲染进程的广播只发主窗口（`app.ts`），不能遍历全部窗口。
 */
export class TabParkingWindow {
  private window: BrowserWindow | null = null;
  /** 窗口被关掉过：不再重建（见类说明）。 */
  private ended = false;

  /** 停进来；视图同一时刻只能挂在一个窗口上，调用方先从主窗口摘下。 */
  park(view: WebContentsView): void {
    this.ensure()?.contentView.addChildView(view);
  }

  /** 移出（要挂到主窗口或标签关闭）；不在这里时什么也不做。 */
  release(view: WebContentsView): void {
    this.window?.contentView.removeChildView(view);
  }

  close(): void {
    this.ended = true;
    if (this.window && !this.window.isDestroyed()) this.window.destroy();
    this.window = null;
  }

  private ensure(): BrowserWindow | null {
    if (this.ended) return null;
    if (this.window) return this.window;
    const window = new BrowserWindow({
      show: false,
      skipTaskbar: true,
      focusable: false,
      width: 200,
      height: 150,
      webPreferences: { backgroundThrottling: false },
    });
    window.once("closed", () => {
      this.ended = true;
      this.window = null;
    });
    this.window = window;
    return window;
  }
}
