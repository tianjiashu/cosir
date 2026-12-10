import type { Terminal } from "@xterm/xterm";

/**
 * xterm 选区起点那个单元格在页面上的矩形，选区浮条按它定位（xterm 的选区不是浏览器选区，没有 Range 可量）。交互终端
 * （`components/terminal/terminal-view`）与命令输出阅读器（`terminal-output/output-viewport`）共用这一份换算：
 * 按 `.xterm-screen` 的尺寸与行列数折算单元格，起点行减去视口滚动行；滚出视口时贴到最近的可见行。
 * 没有选区或还没渲染时为 null。
 */
export function xtermSelectionRect(terminal: Terminal): DOMRect | null {
  const position = terminal.getSelectionPosition();
  const screen = terminal.element?.querySelector<HTMLElement>(".xterm-screen");
  if (!position || !screen) return null;
  const bounds = screen.getBoundingClientRect();
  const cellWidth = bounds.width / terminal.cols;
  const cellHeight = bounds.height / terminal.rows;
  const row = Math.min(Math.max(position.start.y - terminal.buffer.active.viewportY, 0), terminal.rows - 1);
  return new DOMRect(bounds.left + position.start.x * cellWidth, bounds.top + row * cellHeight, cellWidth, cellHeight);
}
