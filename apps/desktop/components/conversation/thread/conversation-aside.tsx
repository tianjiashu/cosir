import { createContext, useContext, type ReactNode } from "react";

import { useElementSize, type ElementSize } from "@/hooks/use-element-size";

/**
 * 对话附注：叠在对话视口右上角的旁注（目前只有会话侧栏）。
 *
 * 滚动隔离：附注与对话滚动容器是兄弟，不是它的后代。附注不随对话滚动，放进滚动容器再用 `sticky` 粘住，只是看上去
 * 固定，DOM 上仍是对话内容：dnd-kit 的自动滚动与键盘排序会滚动对话并按对话的滚动量换算坐标，发送后跟随
 * （`FollowAfterSend`）会把附注里的点击当成用户在翻看对话。移到外面，这类按祖先或冒泡判断的代码不需要逐个特例；
 * 滚轮停在附注上也不带动对话。
 *
 * 叠放而不是另占一列：滚动条留在对话区最外侧，附注不挤底部终端。附注固定（`data-conversation-aside="docked"`）时，
 * 内容列按这个属性在右侧让出 `--conversation-aside-width`（见 Thread），不另传一份「是否固定」的状态。
 *
 * 由提供方决定有没有附注：对话页的会话外面提供，看板的子会话详情没有提供方，自然没有附注。
 */
export type ConversationAside = (viewport: ElementSize) => ReactNode;

export const ConversationAsideContext = createContext<ConversationAside | null>(null);

/** 放在包住对话视口的 `relative` 外框里、与视口并列；没有附注时不占节点，也不观察尺寸。 */
export function ConversationAsideSlot() {
  const aside = useContext(ConversationAsideContext);
  return aside === null ? null : <ConversationAsideLayer aside={aside} />;
}

/**
 * 与对话视口同样大的一层，量自己就是量视口；尺寸更新只重渲染这一层，不重绘线程。
 *
 * 层本身用 `invisible` 让开指针，附注以外的地方照常操作对话。不用 `pointer-events-none` 加子元素 `auto`：菜单打开时靠
 * body 上的 `pointer-events: none` 锁住整页，子元素写死 `auto` 会让附注绕过这把锁。
 *
 * `scrollbar-gutter` 让出与对话滚动条等宽的位置，附注不压住滚动条（系统用悬浮滚动条时为 0）；它只对滚动容器生效，
 * 所以是 `overflow-hidden` 而不是 `overflow-clip`。
 */
function ConversationAsideLayer({ aside }: { aside: ConversationAside }) {
  const [ref, viewport] = useElementSize<HTMLDivElement>();
  return (
    <div
      ref={ref}
      className="invisible absolute inset-0 z-floating flex items-start justify-end overflow-hidden [scrollbar-gutter:stable] *:visible"
    >
      {aside(viewport)}
    </div>
  );
}
