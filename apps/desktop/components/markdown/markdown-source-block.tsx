import { Block, type BlockProps } from "streamdown";

import { useRevealBaseline } from "@/components/markdown/stream-reveal";
import { markdownExcerptBlock } from "@/lib/text-selection/excerpt-blocks";

/**
 * `MarkdownText` 的块组件：照常渲染 Streamdown 的块，外面包一层登记源文的容器（可摘录块，见 `excerpt-blocks`）。
 * 块的动画插件只有块组件拿得到，挂载基线在这里落到插件上（见 `stream-reveal.tsx`）。
 *
 * 容器是普通块级 div：不能用 `display: contents`，外层 `space-y-*` 的间距落在直接子元素上，contents 元素
 * 不产生盒子、间距会丢。
 */
export function MarkdownSourceBlock(props: BlockProps) {
  useRevealBaseline(props.animatePlugin);
  return (
    <div {...markdownExcerptBlock(props.content)}>
      <Block {...props} />
    </div>
  );
}
