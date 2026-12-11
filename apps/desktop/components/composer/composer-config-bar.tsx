import type { ReactNode } from "react";

/**
 * 输入框框外右下角的一行：本次运行怎么跑（模型与推理强度、终端权限）。
 *
 * 与输入框分开摆：输入框只装「写什么」，配置在需要时找得到、平时不抢打字区。按钮统一用
 * `COMPOSER_CONFIG_BUTTON_CLASS_NAME`。按输入框所在容器的宽度收窄（`@container` 在二者共同的外层），
 * 模型名先截断。只负责摆放，不持有状态。
 */
export function ComposerConfigBar({ children }: { children: ReactNode }) {
  return <div className="flex min-w-0 items-center justify-end gap-0.5 px-2">{children}</div>;
}
