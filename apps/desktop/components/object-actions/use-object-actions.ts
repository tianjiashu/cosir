import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { useOpenLink, type LinkSource } from "@/components/links/use-open-link";
import { ObjectActions, type ObjectOpen } from "@/lib/object-actions/object-actions";
import type { ObjectTarget } from "@/lib/object-actions/object-targets";

/** 对象动作在界面上要的装配：链接在哪类界面打开（与点击同一个打开器）、调用方给的「打开」、日志来源。 */
export type ObjectActionsSetup = { linkSource: LinkSource; open?: ObjectOpen; source: string; currentFile?: boolean };

/**
 * 在组件里取一个对象的动作：对话通道（`useAddToConversation`）与链接打开器（`useOpenLink`）从这里接进
 * `ObjectActions`。只在菜单内容里调用（菜单打开时才挂载），列表里的每个对象不各订阅一份打开器。
 */
export function useObjectActions(target: ObjectTarget, { linkSource, open, source, currentFile }: ObjectActionsSetup): ObjectActions {
  const conversation = useAddToConversation();
  const links = useOpenLink(linkSource);
  return ObjectActions.forTarget(target, { conversation, links, open, source, currentFile });
}
