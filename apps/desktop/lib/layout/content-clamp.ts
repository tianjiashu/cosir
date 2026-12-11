/** 「显示全部 / 收起」一行占的高度：`mt-1` + `h-6`。 */
export const CLAMP_TOGGLE_HEIGHT = 28;

/**
 * 长内容要不要收起：收起后的高度加上按钮还不比全文矮，收起就只是藏掉几行、换上一个按钮，不如完整显示。
 *
 * 渲染（`components/ui/clamped-content.tsx`）与虚拟列表的估高共用这一条，各写一份会让长对话滚动时跳动。`height` 是内容的
 * 布局高度，不是 `scrollHeight`：后者把公式为防裁切多留的几像素也算进去，一行字都会被当成没显示完。
 */
export function worthClamping(height: number, limit: number): boolean {
  return height > limit + CLAMP_TOGGLE_HEIGHT;
}
