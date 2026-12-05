import type { ReactNode } from "react";

import { PanelResizeHandle } from "@/components/ui/panel-resize-handle";

/**
 * 终端面板在会话页底部的布局槽：负责面板与窗口、对话之间的留白，并把调高度的手柄放进面板上方那道缝里——
 * 留白本身就是拖拽热区，二者因此归同一个组件。
 *
 * 只管位置不管外观：卡片外观由子元素自带 `panel-card` 工具类并自行设置高度；卡片带 `overflow-hidden` 裁剪圆角，
 * 所以手柄必须在卡片之外。高度状态归调用方所有，这里只转发给手柄。
 */
export function TerminalPanelSlot({
  height,
  minHeight,
  maxHeight,
  onHeightChange,
  children,
}: {
  height: number;
  minHeight: number;
  maxHeight: number;
  onHeightChange: (height: number) => void;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 shrink-0 flex-col px-2 pb-2">
      <PanelResizeHandle
        // 缝里的拖拽图标只在悬停或键盘聚焦时出现，平时只留一道干净的缝。
        className="bg-transparent [&>svg]:opacity-0 hover:[&>svg]:opacity-100 focus-visible:[&>svg]:opacity-100"
        label="调整终端面板高度"
        orientation="horizontal"
        direction={-1}
        value={height}
        min={minHeight}
        max={maxHeight}
        onChange={onHeightChange}
      />
      {children}
    </div>
  );
}
