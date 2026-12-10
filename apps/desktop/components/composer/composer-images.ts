import { createContext, useContext } from "react";
import type { ComposerRuntime } from "@assistant-ui/react";

import { MAX_IMAGES_PER_MESSAGE } from "@/lib/assistant/attachments/attachment-upload";

/**
 * 输入框里的待发图片：张数只有一份事实，就是 assistant-ui composer 此刻的附件列表，这里不另记数量。
 *
 * 读 runtime 的 `getState()`（与写入同步），不读 `useAui()` 的快照：快照随下一次刷新才更新，连续几次添加会看到同一个旧数量；
 * 为它补一份账又要跟着删除、发送清空、恢复草稿逐一对账，漏一处名额就回不来。
 * composer 的添加本身是异步的，所以「看余量」与「添加」排队成对做，并发的几次接纳不会看到同一个余量。
 *
 * 上限只为早提示；后端发送时按 `MAX_IMAGES_PER_INPUT` 最终裁决。
 */
export class ComposerImages {
  private adding: Promise<unknown> = Promise.resolve();

  constructor(private readonly composer: () => Pick<ComposerRuntime, "getState" | "addAttachment">) {}

  get full(): boolean {
    return this.composer().getState().attachments.filter((item) => item.type === "image").length >= MAX_IMAGES_PER_MESSAGE;
  }

  /** 还放得下就添加并返回 true，已满返回 false；添加失败抛出，不影响排在后面的。 */
  addIfRoom(file: File): Promise<boolean> {
    const added = this.adding.then(async () => {
      if (this.full) return false;
      await this.composer().addAttachment(file);
      return true;
    });
    this.adding = added.catch(() => undefined);
    return added;
  }
}

/** 由持有 runtime 的宿主提供，每个 runtime 一个；输入框与「+」菜单用的是同一个。 */
export const ComposerImagesContext = createContext<ComposerImages | null>(null);

export function useComposerImages(): ComposerImages {
  const images = useContext(ComposerImagesContext);
  if (!images) throw new Error("ComposerImagesContext 由 AssistantRuntimeTransportHost 提供");
  return images;
}
