import { describe, expect, it, vi } from "vitest";

import imageLimits from "@/electron/main/browser/contract/image-limits.json";
import { click } from "@/electron/main/browser/input/pointer";
import { captureScreenshot } from "@/electron/main/browser/page-capture";
import { geometryOf, type LayoutMetrics } from "@/electron/main/browser/page-geometry";
import { TabEmulation } from "@/electron/main/browser/tab-emulation";

/** 可视视口滚到 (0, 500)、1280×800 CSS 像素，屏幕倍率 2：与真实的 `Page.getLayoutMetrics` 同一形状。 */
function fakeSend() {
  const send = vi.fn(async (...[method]: [method: string, params?: Record<string, unknown>]) => {
    if (method === "Page.getLayoutMetrics") {
      return {
        cssVisualViewport: { pageX: 0, pageY: 500, clientWidth: 1280, clientHeight: 800, scale: 1 },
        layoutViewport: { clientWidth: 2560 },
        cssLayoutViewport: { clientWidth: 1280 },
        cssContentSize: { width: 1280, height: 6000 },
      };
    }
    return { data: "AAAA" };
  });
  const clip = () => (send.mock.calls.find(([method]) => method === "Page.captureScreenshot")![1] as unknown as { clip: Record<string, number>; captureBeyondViewport: boolean });
  return { send: send as never, clip, calls: send };
}

describe("captureScreenshot 截区", () => {
  // 目的：区域就是 Agent 给的那一块；潜在缺陷：沿用元素截图的边距，或忘了加滚动，截到别处。
  it("captures a viewport region in document coordinates without a margin", async () => {
    const { send, clip } = fakeSend();
    await captureScreenshot(send, "jpeg", { region: { x: 100, y: 40, width: 400, height: 300 } });
    expect(clip()).toMatchObject({ clip: { x: 100, y: 540, width: 400, height: 300, scale: 0.5 }, captureBeyondViewport: false });
  });

  // 目的：小区域放大看清；潜在缺陷：小图按原尺寸截，模型看不清图标或数字。
  it("enlarges a small region by the element rule", async () => {
    const { send, clip } = fakeSend();
    await captureScreenshot(send, "jpeg", { region: { x: 0, y: 0, width: 80, height: 20 } });
    expect(clip().clip.scale).toBe(4 * 0.5);
    const { send: other, clip: otherClip } = fakeSend();
    await captureScreenshot(other, "jpeg", { region: { x: 0, y: 0, width: 400, height: 80 } });
    expect(otherClip().clip.scale).toBe(2 * 0.5);
  });

  // 目的：越界就报错而不是裁剪；潜在缺陷：裁剪后的图与 Agent 给的坐标对不上，又没有提示。
  it.each([
    { x: 1200, y: 0, width: 100, height: 10 },
    { x: 0, y: 700, width: 10, height: 101 },
  ])("rejects a region reaching outside the viewport and sends no capture", async (region) => {
    const { send, calls } = fakeSend();
    await expect(captureScreenshot(send, "jpeg", { region })).rejects.toMatchObject({ code: "OUT_OF_VIEWPORT" });
    expect(calls.mock.calls.map(([method]) => method)).toEqual(["Page.getLayoutMetrics"]);
  });

  // 目的：改截区不波及其他三种截法；潜在缺陷：区域分支改动了视口截图或冻结帧的缩放。
  it("keeps the viewport, element and freeze-frame captures as they were", async () => {
    const viewport = fakeSend();
    await captureScreenshot(viewport.send, "jpeg", {});
    expect(viewport.clip()).toMatchObject({ clip: { x: 0, y: 500, width: 1280, height: 800, scale: 0.5 }, captureBeyondViewport: false });
    const element = fakeSend();
    await captureScreenshot(element.send, "jpeg", { element: { x: 100, y: 40, width: 400, height: 300 } });
    expect(element.clip()).toMatchObject({ clip: { x: 92, y: 532, width: 416, height: 316, scale: 0.5 }, captureBeyondViewport: true });
    const freeze = fakeSend();
    await captureScreenshot(freeze.send, "png", { devicePixels: true });
    expect(freeze.clip().clip.scale).toBe(1);
  });

  // 目的：整页截图封顶后要说清截了多少；潜在缺陷：模型以为图里就是整页，漏看下面的内容（或每次都被告知「可能截断」而不知真假）。
  it("reports the real page height only when a full-page capture was cut", async () => {
    const page = fakeSend();
    await expect(captureScreenshot(page.send, "jpeg", { fullPage: true })).resolves.toMatchObject({ image: "data:image/jpeg;base64,AAAA", fullPageCut: { pageHeight: 6000, shownHeight: 4000 } });
    expect(page.clip().clip.height).toBe(4000);
    const viewport = fakeSend();
    await expect(captureScreenshot(viewport.send, "jpeg", {})).resolves.toMatchObject({ fullPageCut: null });
  });
});

const MAX_SIDE = imageLimits.maxSidePx;
const LEFT_CLICK = { button: "left" as const, clickCount: 1 as const, repeat: 1, modifiers: [] };

/**
 * 一个按 `setDeviceMetricsOverride` 排版的 Chromium 替身：`Page.getLayoutMetrics` 报最近一次模拟的宽高（非手机：
 * 可视视口 = 视口）与屏幕倍率。真实 Chromium 上出图像素 = clip 尺寸 × clip.scale × 设备像素比。
 */
function fakeChromium(dpr: number) {
  let viewport = { width: 0, height: 0 };
  const calls: [string, Record<string, unknown>][] = [];
  const send = async (method: string, params: Record<string, unknown> = {}): Promise<never> => {
    calls.push([method, params]);
    if (method === "Emulation.setDeviceMetricsOverride") viewport = { width: params.width as number, height: params.height as number };
    if (method === "Page.getLayoutMetrics") {
      const metrics: LayoutMetrics = {
        cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: viewport.width, clientHeight: viewport.height, scale: 1 },
        layoutViewport: { clientWidth: viewport.width * dpr },
        cssLayoutViewport: { clientWidth: viewport.width },
        cssContentSize: { width: viewport.width, height: 9000 },
      };
      return metrics as never;
    }
    return (method === "Page.captureScreenshot" ? { data: "AAAA" } : {}) as never;
  };
  /** 最近一次截图实际出图的像素尺寸。 */
  const output = () => {
    const { clip } = calls.filter(([method]) => method === "Page.captureScreenshot").at(-1)![1] as { clip: { width: number; height: number; scale: number } };
    return { width: clip.width * clip.scale * dpr, height: clip.height * clip.scale * dpr };
  };
  return { send, calls, output };
}

/** 跟随面板的标签挂在 `box` 大小的占位上；动作经同一个替身取几何、发鼠标事件。 */
async function followingTab(box: { width: number; height: number }, dpr = 1) {
  const chromium = fakeChromium(dpr);
  // 与真实会话一样经 `onCommand` 交出原始命令：已生效的模拟按它记下。
  const emulation = new TabEmulation((method, params, options) => {
    const sent = chromium.send(method, params);
    options?.onCommand?.(sent);
    return sent;
  }, () => {}, () => {});
  emulation.show({ x: 0, y: 0, ...box });
  await emulation.start(new AbortController().signal);
  const dispatched: Record<string, unknown>[] = [];
  const session = {
    geometry: async () => geometryOf(await chromium.send("Page.getLayoutMetrics")),
    toInput: (point: { x: number; y: number }) => emulation.toInput(point),
    cdp: async (_method: string, params: Record<string, unknown>) => { dispatched.push(params); },
    inputUnit: async (_method: string, down: Record<string, unknown>) => { dispatched.push(down); },
  };
  return { chromium, emulation, session: session as never, dispatched };
}

describe("截图像素即 browser_act 坐标", () => {
  // 目的：宽屏上跟随面板的视口截图不超过后端存图上限；潜在缺陷：按 3440 宽出图，入库时被静默缩小，图上量的坐标偏 1.34 倍。
  it.each([1, 2])("shrinks a 3440-wide follow-panel viewport capture to the image limit (dpr %s)", async (dpr) => {
    const { chromium, emulation } = await followingTab({ width: 3440, height: 1300 }, dpr);
    expect(emulation.current).toMatchObject({ width: 3440, height: 1300, follows: true });
    const shot = await captureScreenshot(chromium.send, "jpeg", { quality: 85 });
    const { width, height } = chromium.output();
    expect(Math.round(width)).toBeLessThanOrEqual(MAX_SIDE);
    expect(Math.round(width)).toBeGreaterThanOrEqual(MAX_SIDE - 1);
    expect(shot.fitScale).toBeCloseTo(width / 3440, 10);
    expect(height).toBeCloseTo(1300 * shot.fitScale, 6);
  });

  // 目的：Agent 照图上的像素点，落到页面上的同一处；潜在缺陷：坐标不按缩放换回 CSS 像素，点到左上方。
  it("maps a point on the shrunk screenshot back to CSS pixels before dispatching", async () => {
    const { chromium, session, dispatched } = await followingTab({ width: 3440, height: 1300 });
    const { fitScale } = await captureScreenshot(chromium.send, "jpeg", {});
    await click(session, { x: 2500, y: 100 }, LEFT_CLICK);
    expect(dispatched[0]).toMatchObject({ type: "mouseMoved" });
    expect(dispatched[0].x).toBeCloseTo(2500 / fitScale, 6);
    expect(dispatched[0].y).toBeCloseTo(100 / fitScale, 6);
    // 越界按截图像素判断：图只有约 2576 宽，2576 之外的坐标不再被当成 CSS 像素静默接受。
    await expect(click(session, { x: MAX_SIDE, y: 100 }, LEFT_CLICK)).rejects.toMatchObject({ code: "OUT_OF_VIEWPORT", message: expect.stringContaining("viewport screenshot") });
  });

  // 目的：视口变了，坐标按此刻的视口截图算；潜在缺陷：沿用宽屏时的缩放，面板变窄后点到别处。
  it("follows the current viewport after the panel shrinks", async () => {
    const { emulation, session, dispatched } = await followingTab({ width: 3440, height: 1300 });
    emulation.show({ x: 0, y: 0, width: 1280, height: 800 });
    await emulation.prepareInput(new AbortController().signal);
    await click(session, { x: 1000, y: 100 }, LEFT_CLICK);
    expect(dispatched[0]).toMatchObject({ x: 1000, y: 100 });
    await expect(click(session, { x: 1280, y: 100 }, LEFT_CLICK)).rejects.toMatchObject({ code: "OUT_OF_VIEWPORT" });
  });

  // 目的：区域截图的 region 与动作坐标同一坐标系；潜在缺陷：region 按 CSS 像素截，与图上量的位置对不上。
  it("reads a region in screenshot pixels and keeps its image within the limit", async () => {
    const { chromium } = await followingTab({ width: 3440, height: 1300 });
    const viewport = await captureScreenshot(chromium.send, "jpeg", {});
    await captureScreenshot(chromium.send, "jpeg", { region: { x: 1000, y: 100, width: 1500, height: 800 } });
    const { clip } = chromium.calls.filter(([method]) => method === "Page.captureScreenshot").at(-1)![1] as { clip: Record<string, number> };
    expect(clip.x).toBeCloseTo(1000 / viewport.fitScale, 6);
    expect(clip.width).toBeCloseTo(1500 / viewport.fitScale, 6);
    expect(Math.round(chromium.output().width)).toBeLessThanOrEqual(MAX_SIDE);
    await expect(captureScreenshot(chromium.send, "jpeg", { region: { x: 2000, y: 0, width: 600, height: 10 } })).rejects.toMatchObject({ code: "OUT_OF_VIEWPORT" });
  });

  // 目的：整页、放大的元素截图、手机模拟下更宽的可视视口都不超过上限；潜在缺陷：只管视口截图，其余照旧入库被缩。
  it("keeps full-page, enlarged element and wide mobile captures within the limit", async () => {
    const page = await followingTab({ width: 1280, height: 800 }, 2);
    const full = await captureScreenshot(page.chromium.send, "jpeg", { fullPage: true });
    expect(Math.round(page.chromium.output().height)).toBeLessThanOrEqual(MAX_SIDE);
    expect(full.fullPageCut).toEqual({ pageHeight: 9000, shownHeight: 4000 });
    const element = await captureScreenshot(page.chromium.send, "jpeg", { element: { x: 0, y: 0, width: 2000, height: 100 } });
    expect(Math.round(page.chromium.output().width)).toBeLessThanOrEqual(MAX_SIDE);
    expect(element.fitScale).toBeLessThan(1);

    // 手机模拟 2000 宽、网页声明 4000 宽：可视视口 4000 宽、页面缩放 0.5（形状见 page-geometry.ts）。
    const calls: [string, Record<string, unknown>][] = [];
    const mobile = async (method: string, params: Record<string, unknown> = {}): Promise<never> => {
      calls.push([method, params]);
      if (method !== "Page.getLayoutMetrics") return { data: "AAAA" } as never;
      return {
        cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 4000, clientHeight: 2000, scale: 0.5 },
        layoutViewport: { clientWidth: 2000 },
        cssLayoutViewport: { clientWidth: 4000 },
        cssContentSize: { width: 4000, height: 4000 },
      } as never;
    };
    await captureScreenshot(mobile, "jpeg", {});
    const { clip } = calls.find(([method]) => method === "Page.captureScreenshot")![1] as { clip: { width: number; scale: number } };
    expect(Math.round(clip.width * clip.scale * 0.5)).toBeLessThanOrEqual(MAX_SIDE);
  });

  // 目的：冻结帧按屏幕像素出图、不入库，不受上限；潜在缺陷：给停靠区的冻结帧也被缩小、变糊。
  it("leaves the freeze frame at device pixels", async () => {
    const { chromium } = await followingTab({ width: 3440, height: 1300 }, 2);
    await expect(captureScreenshot(chromium.send, "png", { devicePixels: true })).resolves.toMatchObject({ fitScale: 1 });
    expect(chromium.output()).toEqual({ width: 6880, height: 2600 });
  });
});
