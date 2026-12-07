import { ContextMenu } from "radix-ui";

import { FileEntryMenuItems } from "@/components/files/file-entry-menu-items";
import { useOpenLink } from "@/components/links/use-open-link";
import { useReferenceBridge } from "@/components/workspace-references/reference-bridge";
import { copyText } from "@/lib/clipboard";
import type { ContextTarget } from "@/lib/context-menu/context-targets";
import { FileEntryActions } from "@/lib/files/file-entry-actions";
import type { LinkTarget, WebLink } from "@/lib/links/resolve-link";
import { MenuItem, MenuSeparator } from "./message-context-menu";

/**
 * 右键命中的对象这一层：
 *
 * - 网页：在内置浏览器打开（有所属 Session 的桌面宿主里）· 用系统浏览器打开 · 复制链接；邮件地址用邮件应用打开、复制地址。
 * - 文件与目录（工作区路径、本机路径、本机网页文件）：与目录树、交付物同一份条目菜单（`FileEntryActions`）；
 *   本机网页文件另在最前给「在内置浏览器打开」。
 * - 图片：复制图片；对应着文件时（交付、读图）再接这个文件的条目菜单。
 *
 * 打开与安全确认都经线程的打开器（`useOpenLink`），与点击走同一条路。
 */
export function TargetMenuItems({ target }: { target: ContextTarget }) {
  if (target.kind === "image") {
    return (
      <>
        <MenuItem onSelect={() => void copyText({ image: target.src }, { success: "已复制图片", logEvent: "image_copy_failed", logData: { src: target.src } })}>
          复制图片
        </MenuItem>
        {target.file && <FileTargetItems target={target.file} separated />}
      </>
    );
  }
  const link = target.target;
  if (link.kind === "web") return <WebLinkItems target={link} />;
  return <FileTargetItems target={link} directory={target.directory} />;
}

function WebLinkItems({ target }: { target: WebLink }) {
  const opener = useOpenLink("message");
  if (target.reach === "mail") {
    const address = target.url.replace(/^mailto:/i, "");
    return (
      <>
        <MenuItem onSelect={() => opener.openWebIn(target, "system")}>用邮件应用打开</MenuItem>
        <MenuItem onSelect={() => void copyText(address, { success: "已复制邮件地址", logEvent: "link_copy_failed", logData: { kind: "mail" } })}>复制邮件地址</MenuItem>
      </>
    );
  }
  return (
    <>
      {opener.canOpenInBrowser && <MenuItem onSelect={() => opener.openWebIn(target, "browser")}>在内置浏览器打开</MenuItem>}
      <MenuItem onSelect={() => opener.openWebIn(target, "system")}>用系统浏览器打开</MenuItem>
      <MenuItem onSelect={() => void copyText(target.url, { success: "已复制链接", logEvent: "link_copy_failed", logData: { kind: "web", reach: target.reach } })}>复制链接</MenuItem>
    </>
  );
}

/**
 * 指向文件或目录的目标：条目菜单，「在文件浏览器中打开」就是点击的默认打开。本机网页文件在最前多一项内置浏览器。
 * 不是条目的目标（页内锚点）或当前没有工作区时没有这一层。
 */
function FileTargetItems({ target, directory, separated = false }: { target: LinkTarget; directory?: boolean; separated?: boolean }) {
  const opener = useOpenLink("message");
  const bridge = useReferenceBridge();
  const browseTarget = target.kind === "page" ? target.workspace : target;
  const actions = FileEntryActions.forTarget(target, bridge?.fileScope ?? null, {
    bridge,
    directory,
    source: "conversation_link",
    openInFileBrowser: browseTarget && (browseTarget.kind === "workspace" || browseTarget.kind === "local-path")
      ? () => opener.open(browseTarget)
      : undefined,
  });
  if (!actions) return null;
  return (
    <>
      {target.kind === "page" && (
        <>
          {separated && <MenuSeparator />}
          <MenuItem onSelect={() => opener.open(target)}>在内置浏览器打开</MenuItem>
        </>
      )}
      <FileEntryMenuItems actions={actions} parts={ContextMenu} separated={separated || target.kind === "page"} />
    </>
  );
}
