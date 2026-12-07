import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import type { BlockProps } from "streamdown";

/**
 * 流式正文逐字淡入的参数，全应用只有 `MarkdownText` 一处使用（`tests/unit/stream-reveal-guard.test.ts` 守着）。
 * 必须按字切：默认按空白切词，一整句中文会被当成一个单位。模块级常量是因为 Streamdown 按引用比较这一项，
 * 内联对象会让每次渲染都穿透它的 memo。字级 span 只在该 part 运行中存在，结束时一次收回。
 */
export const STREAM_REVEAL = { animation: "fadeIn", duration: 160, sep: "char", stagger: 8 } as const;

/** 本次挂载的首次提交是否还没完成；默认（不在淡入作用域里）恒为否。 */
const RevealMountingContext = createContext<() => boolean>(() => false);

/**
 * 淡入的挂载基线：挂载时已经有的正文算「已经显示过」，只有挂载之后新到的字才淡入。
 *
 * Streamdown 把「已显示多少字」存在每个块的动画插件里，插件随组件实例创建、从 0 起算；对话页按会话重挂、
 * 后台任务里重开子会话、渲染出错后重试，都会让正在输出的那段回复把已经写好的字整段重新淡入一遍。用户看
 * 到的是「点开又重新加载」，CPU 紧时字迟迟不出来。基线在这里定，`MarkdownText` 包一层即可，所有渲染面同一规则。
 */
export function StreamRevealScope({ children }: { children: ReactNode }) {
  const mounting = useRef(true);
  // 子组件的 layout effect 先于这里执行：块在首次提交里 commit 完，基线才关闭。
  useLayoutEffect(() => {
    mounting.current = false;
  }, []);
  const isMounting = useRef(() => mounting.current).current;
  return <RevealMountingContext.Provider value={isMounting}>{children}</RevealMountingContext.Provider>;
}

/**
 * 块组件里调用：块在作用域的首次提交里出现，就把它当前的全部字记为已显示。
 *
 * 插件在下一次 rehype 前才知道这一块有多少字，所以先记成「全部」，Block 的 commit（layout effect）随后把它
 * 换成真实字数；之后流式追加的字照常淡入。挂载之后才出现的块不受影响，整块淡入。重复设置是幂等的
 * （StrictMode 的双次渲染无害）。
 */
export function useRevealBaseline(animatePlugin: BlockProps["animatePlugin"]): void {
  const isMounting = useContext(RevealMountingContext);
  const seeded = useRef(false);
  if (seeded.current) return;
  seeded.current = true;
  if (animatePlugin && isMounting()) animatePlugin.setPrevContentLength(Number.MAX_SAFE_INTEGER);
}
