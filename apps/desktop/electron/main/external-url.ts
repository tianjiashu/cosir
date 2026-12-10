import { shell, type BaseWindow } from "electron";

import { logDesktopEvent } from "./desktop-log";
import { showFailureNotice } from "./failure-notice";

/** 只放行网页与邮件地址：地址来自模型、工作区文件或网页，其他协议会启动本机程序或打开本机文件。 */
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** 能否交给默认浏览器或邮件应用；菜单据此决定给不给入口。 */
export function isExternalUrl(url: string): boolean {
  return URL.canParse(url) && EXTERNAL_PROTOCOLS.has(new URL(url).protocol);
}

/**
 * 把外部地址交给默认浏览器或邮件应用：宿主唯一的外链出口，主窗口的站外链接与内置浏览器网页的右键菜单都经它
 * （`tests/unit/external-url.test.ts` 守着）。点链接本身就是用户的意思，不再询问；安全边界是上面的协议白名单。
 * 系统打不开（没有关联应用等）时用原生提示告诉用户，不向外抛。
 */
export async function openExternalUrl(url: string, window: BaseWindow | undefined): Promise<void> {
  if (!isExternalUrl(url)) {
    logDesktopEvent("WARNING", "external_url", "external_url_blocked", { protocol: URL.canParse(url) ? new URL(url).protocol : null });
    return;
  }
  try {
    await shell.openExternal(url);
  } catch (error) {
    logDesktopEvent("WARNING", "external_url", "external_url_failed", { protocol: new URL(url).protocol }, error);
    await showFailureNotice(window, "无法打开这个链接", "系统没有可以打开它的应用，或打开时出错。可以复制链接后自行打开。");
  }
}
