import { FORK_REPLY_HINT, useForkReply } from "@/components/conversation/thread/use-fork-reply";
import { MenuItem, MenuItemHint, MenuSeparator } from "./message-context-menu";

/**
 * 助手回复的会话层：「从这里分叉」，与回复脚注的分叉按钮同一份判断（`useForkReply`）。被挡住时置灰并写出原因，入口不隐藏；
 * 可用时写出后果（开新会话、当前会话不变）。只读线程或线程没有分叉入口时整层不出现（连同前面的分隔线）。
 * 判断只在菜单打开时订阅，不让消息本身随看板与活动变化重渲染。
 */
export function ForkSessionMenuItems() {
  const fork = useForkReply();
  if (!fork) return null;
  return (
    <>
      <MenuSeparator />
      <MenuItem disabled={!fork.available} onSelect={fork.run}>
        从这里分叉
        <MenuItemHint>{fork.blockedReason ?? FORK_REPLY_HINT}</MenuItemHint>
      </MenuItem>
    </>
  );
}
