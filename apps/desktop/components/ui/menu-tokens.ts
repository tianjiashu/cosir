/**
 * 下拉菜单与右键菜单（radix DropdownMenu / ContextMenu）的基础外观：弹层底板与菜单项。底板是悬浮一级
 * （`shadow-floating`，自带淡描边，不另画 border）。菜单项自带禁用态（变淡），各处不再各写一遍。
 *
 * 各处只在此基础上用 `cn` 追加自身差异（宽度、滚动、图标间距、选中态等），不再各写一份完整类名。
 */
export const MENU_CONTENT_CLASS = "z-overlay rounded-md bg-popover p-1 text-sm shadow-floating";

/**
 * 禁用态变淡：整项减半；带说明（`MENU_ITEM_HINT_ATTRIBUTE`，如置灰的原因）的项只让说明以外的直接子元素减半——说明正是告诉
 * 用户为什么不能用，要和正常文字一样读得清，不能随置灰一起淡化（opacity 会乘到子元素上，子元素无法自己恢复）。
 * 所以带说明的项要把标签包进一个元素，不能把文字直接放在项里。
 */
export const MENU_ITEM_CLASS = "cursor-default rounded px-2 py-1.5 outline-none focus:bg-muted [&[data-disabled]:not(:has(>[data-menu-hint]))]:opacity-50 [&[data-disabled]:has(>[data-menu-hint])>:not([data-menu-hint])]:opacity-50";

/** 菜单项下方一行说明的标记与外观（见 `MENU_ITEM_CLASS` 的禁用态）。 */
export const MENU_ITEM_HINT_ATTRIBUTE = "data-menu-hint";
export const MENU_ITEM_HINT_CLASS = "block text-xs text-muted-foreground";
