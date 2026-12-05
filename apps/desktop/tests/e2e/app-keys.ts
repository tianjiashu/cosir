import type { Page } from "@playwright/test";

import { HostPlatform } from "../../electron/shared/host-platform";
import { playwrightKeys } from "../../electron/shared/key-names";
import { shortcutCombo, type ShortcutId } from "../../lib/keyboard/shortcuts";

/**
 * E2E 里按键的唯一写法：应用自己的按键规则按应用此刻认定的平台（`src/main.tsx` 写在 `<html data-platform>`，宿主或
 * 宿主替身报告的为准，没有宿主时按浏览器推断）取键位，不按跑测试的机器（`process.platform`、手写 `ControlOrMeta`）
 * 另判一次——宿主替身可以扮成别的平台，两者对不上时测试按的键应用根本不认。
 *
 * - 登记过的快捷键：`keys.shortcut(id)`，键位只在 `lib/keyboard/shortcuts.ts`；
 * - 应用自己判断、但不在登记表里的组合（如「多按一个 Shift 不该触发」的反例）：`keys.combo("mod+shift+enter")`；
 * - 第三方编辑器自己的文字编辑键（撤销、全选、文档末尾，不在登记表里）：`keys.editing("mod+z")`。ProseMirror 与
 *   CodeMirror 按 `navigator` 判断 `Mod`，所以这一类按浏览器所在系统解释，宿主替身扮成别的平台时也一样；
 * - 带修饰键的点击：`keys.primaryModifier`。
 * 终端语义的字面按键（Ctrl+C 中断、Ctrl+D 结束输入）各平台相同，直接写。
 * 桌面 E2E 同样适用：真实宿主报告的平台也写在 `data-platform` 上。
 */
export async function appKeys(page: Page) {
  const html = await page.waitForSelector("html[data-platform]", { state: "attached" });
  const platform = HostPlatform.of((await html.getAttribute("data-platform")) ?? "");
  return {
    platform,
    shortcut: (id: ShortcutId) => playwrightKeys(shortcutCombo(id, platform), platform),
    combo: (keys: string) => playwrightKeys(keys, platform),
    editing: (keys: string) => playwrightKeys(keys),
    primaryModifier: playwrightKeys(platform.primaryModifier, platform) as "Meta" | "Control",
  };
}
