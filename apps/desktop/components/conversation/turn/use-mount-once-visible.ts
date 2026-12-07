import { useState } from "react";

/**
 * 回合里会被收起的块该不该挂载：第一次可见才挂载，之后一直保持挂载，收起只是隐藏。
 *
 * 打开一个落定的会话时，收起的过程（调用行、过程中的旁白）不挂载，首屏只渲染看得见的部分；运行中看过的块
 * 落定后被收起也不卸载，正文 DOM 不动、不闪，展开时直接显示。用户展开过的块同理，再收起不卸载。
 */
export function useMountOnceVisible(visible: boolean): boolean {
  const [mounted, setMounted] = useState(visible);
  if (visible && !mounted) setMounted(true);
  return mounted || visible;
}
