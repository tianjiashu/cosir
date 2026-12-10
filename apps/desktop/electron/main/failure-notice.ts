import { dialog, type BaseWindow } from "electron";

/** 原生的失败提示，只有一个「好」：宿主自己发起的操作（原生菜单、外链）没有界面可以报错时用。 */
export async function showFailureNotice(window: BaseWindow | undefined, message: string, detail: string): Promise<void> {
  const options = { type: "warning" as const, message, detail, buttons: ["好"], noLink: true };
  await (window ? dialog.showMessageBox(window, options) : dialog.showMessageBox(options));
}
