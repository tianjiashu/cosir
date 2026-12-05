import type { CdpSession } from "./cdp-session";
import type { Box } from "./input/element";
import { imageFit, readGeometry, shotAreaToViewport } from "./page-geometry";

/** 整页截图的最大高度（CSS 像素）：再长的页面模型也看不清，按需滚动后再截。比图片上限高，所以截满时图会整体缩小。 */
const FULL_PAGE_MAX_HEIGHT = 4_000;

/** 元素截图四周留的边（CSS 像素）：贴边截看不出元素和周围的关系。 */
const ELEMENT_MARGIN = 8;
/** 元素截图较短的一边至少放大到这么多像素，至多放大 4 倍：小图标按原尺寸截，模型看不清。 */
const ELEMENT_MIN_SIDE = 160;
const ELEMENT_MAX_ZOOM = 4;

/**
 * `element`：只截这个元素（主视口的 CSS 像素，`input/element.ts` 的 `box`），四周加边。`region`：只截 Agent 给的
 * 这一块（视口截图上的像素，见 `page-geometry.ts` 的 `shotAreaToViewport`），不加边，必须整块落在截图内。
 * 三者互斥；小的两种按同一规则放大。
 */
export type CaptureOptions = { quality?: number; fullPage?: boolean; element?: Box; region?: Box; devicePixels?: boolean; timeoutMs?: number };

/**
 * 截到的图（data URL）；`fitScale` 是为不超过图片上限乘上的缩放（≤1，没缩为 1；视口截图的它就是 `shotScale`）；
 * 整页截图因页面过长被截断时另报页面实际高度与图里的高度（CSS 像素），其余为 null。
 */
export type Capture = { image: string; fitScale: number; fullPageCut: { pageHeight: number; shownHeight: number } | null };

/**
 * 截图，返回 data URL 与整页截断的事实（模型据此知道下面还有内容、要滚动去看，而不是页面到此为止）。用 CDP 而不是 `capturePage`：没摆上面板的标签停在从不显示的停靠窗口里，
 * 截图要与窗口是否显示无关（隐藏窗口里截图靠 `configureBrowserEngine` 开的 Chromium 特性）。截区（`clip`）是文档坐标：
 * 视口与元素的位置都要加上滚动。
 *
 * 按 CSS 像素出图（`clip.scale = 1 / 设备像素比`）：可视视口多大就是多大的图，不随屏幕倍率翻倍——模型按
 * 分辨率计费，多出来的像素看不出更多东西。最长边超过图片上限时再整体缩小（`imageFit`），四种截法同一条规则，
 * 后端入库因此不再缩；视口截图的缩放与坐标换算同源（`PageGeometry.shotScale`），图上的像素就是 browser_act 的坐标。
 * `fullPage` 截整页，高度封顶。`devicePixels` 按屏幕像素出图、不受上限（冻结帧不入库）、`timeoutMs` 缩短每条命令的
 * 时限，都只给停靠区的冻结帧用。
 */
export async function captureScreenshot(send: CdpSession["send"], format: "jpeg" | "png", options: CaptureOptions = {}): Promise<Capture> {
  const timing = { timeoutMs: options.timeoutMs };
  const geometry = await readGeometry((method, params) => send(method, params, timing));
  const { visual, content, deviceRatio } = geometry;
  const clip = options.element
    ? elementClip(options.element, visual)
    : options.region
      ? regionClip(shotAreaToViewport(options.region, geometry), visual)
      : options.fullPage
        ? { x: 0, y: 0, width: visual.width, height: Math.min(content.height, FULL_PAGE_MAX_HEIGHT) }
        : visual;
  const zoom = options.element || options.region ? Math.min(ELEMENT_MAX_ZOOM, Math.max(1, ELEMENT_MIN_SIDE / Math.min(clip.width, clip.height))) : 1;
  const fitScale = options.devicePixels ? 1 : imageFit(clip.width * zoom, clip.height * zoom);
  const { data } = await send<{ data: string }>("Page.captureScreenshot", {
    format,
    ...(options.quality === undefined ? {} : { quality: options.quality }),
    clip: { ...clip, scale: options.devicePixels ? zoom : (zoom * fitScale) / deviceRatio },
    // 元素可能比视口大（长表格）：超出视口的部分也要画出来。
    captureBeyondViewport: Boolean(options.fullPage || options.element),
  }, timing);
  const cut = !options.element && !options.region && options.fullPage && content.height > FULL_PAGE_MAX_HEIGHT;
  return {
    image: `data:image/${format};base64,${data}`,
    fitScale,
    fullPageCut: cut ? { pageHeight: Math.round(content.height), shownHeight: FULL_PAGE_MAX_HEIGHT } : null,
  };
}

/** 区域（视口 CSS 坐标，已确认落在可视视口内）换到文档坐标。 */
function regionClip(region: Box, visual: Box): Box {
  return { x: visual.x + region.x, y: visual.y + region.y, width: region.width, height: region.height };
}

/** 元素（视口坐标）换到文档坐标，四周加一圈边，不越过页面左上角，高度与整页截图同一上限。 */
function elementClip(element: Box, visual: Box): Box {
  const x = Math.max(0, visual.x + element.x - ELEMENT_MARGIN);
  const y = Math.max(0, visual.y + element.y - ELEMENT_MARGIN);
  return {
    x,
    y,
    width: visual.x + element.x + element.width + ELEMENT_MARGIN - x,
    height: Math.min(visual.y + element.y + element.height + ELEMENT_MARGIN - y, FULL_PAGE_MAX_HEIGHT),
  };
}
