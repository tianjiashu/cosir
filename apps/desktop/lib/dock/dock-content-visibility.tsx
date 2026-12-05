import { createContext, useContext } from "react";

/**
 * 停靠区里一块内容此刻是否被用户看着：面板展开、它是激活标签、当前是对话页。由停靠区一处推导
 * （`components/dock/dock-contents.tsx`），内容只订阅，不各自拼条件。
 *
 * 不可见的内容仍挂着（`hidden`，阅读状态都在），但要停下看不见时没意义或有害的工作：文件监听与轮询、全局热键、
 * 选区浮条、媒体播放；原生网页画面必须摘下。读尺寸与滚动的地方另做 DOM 自检（`checkVisibility`），因为
 * 隐藏也可能来自内容自己的布局。停靠区之外默认可见。
 */
const DockContentVisibleContext = createContext(true);

export const DockContentVisibleProvider = DockContentVisibleContext.Provider;

export function useDockContentVisible(): boolean {
  return useContext(DockContentVisibleContext);
}
