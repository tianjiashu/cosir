import { CircleAlertIcon, CircleCheckIcon } from "lucide-react";
import { useState } from "react";

import { useOpenLink } from "@/components/links/use-open-link";
import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { ObjectMoreButton } from "@/components/object-actions/object-more-button";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import type { BrowserDownload } from "@/electron/shared/host-contract";
import { formatByteSize } from "@/lib/format/byte-size";
import type { LocalPathLink } from "@/lib/links/resolve-link";
import { objectTargetRef, type ObjectTarget } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";

/**
 * 会话页最近的下载：网页内容底部的一条，平时只显示最新一次，多于一次时可展开全部（新的在上）。
 *
 * 下载列表是宿主事实（随浏览器状态推送，旧的在前），下载归 Session 不归标签，触发它的标签关掉后仍在；这里只渲染，
 * 文件落在 Session 所在工作区的下载目录。
 *
 * 已完成的下载就是一个本机文件，按本机路径对象（`local-path`，路径是推送里的落盘路径）处理，与对话里的文件链接同一个
 * 对象：点文件名在面板里打开（`useOpenLink`），右键与悬停「⋯」是文件的对象菜单（添加到对话、复制 ▸、另存为、打开方式 ▸、
 * 在 X 中显示），可拖到访达或其他应用。进行中、已取消、失败的下载还不是文件，只显示状态。
 */
export function DownloadBar({ downloads }: { downloads: readonly BrowserDownload[] }) {
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? [...downloads].reverse() : downloads.slice(-1);

  return (
    <div role="region" aria-label="下载" className="bg-muted/40 flex shrink-0 items-start gap-1 px-2 py-1 text-xs">
      <ObjectContextMenu linkSource="tool" surface="download_bar">
        <ul className="flex min-w-0 flex-1 flex-col">
          {shown.map((download) => <DownloadRow key={download.id} download={download} />)}
        </ul>
      </ObjectContextMenu>
      {downloads.length > 1 && (
        <Button type="button" size="xs" variant="ghost" className="text-muted-foreground mt-0.5" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "收起" : `全部 ${downloads.length} 个`}
        </Button>
      )}
    </div>
  );
}

/** 一次下载。完成的行登记本机路径对象：右键、「⋯」与拖动都从它出发。 */
function DownloadRow({ download }: { download: BrowserDownload }) {
  const links = useOpenLink("tool");
  const file: LocalPathLink | null = download.state === "completed" ? { kind: "local-path", path: download.path } : null;
  const object: ObjectTarget | null = file && { kind: "link", target: file };
  const drag = useObjectDrag(object);
  return (
    <li ref={object ? objectTargetRef(object) : undefined} {...drag} data-reveal-scope={object ? true : undefined} data-download-state={download.state}
      className="flex h-7 min-w-0 items-center gap-2">
      <DownloadStateIcon state={download.state} />
      {file ? (
        <button type="button" title={download.path} aria-label={`打开 ${download.filename}`}
          className="hover:text-foreground focus-visible:ring-ring min-w-0 truncate rounded-sm text-left underline-offset-2 outline-none hover:underline focus-visible:ring-2"
          onClick={() => links.open(file)}>
          {download.filename}
        </button>
      ) : (
        <span className="min-w-0 truncate" title={download.path}>{download.filename}</span>
      )}
      <span className={cn("text-muted-foreground shrink-0 tabular-nums")}>{downloadStatus(download)}</span>
      {object && <ObjectMoreButton target={object} name={download.filename} linkSource="tool" source="download_bar" className="size-6 shrink-0" />}
    </li>
  );
}

function DownloadStateIcon({ state }: { state: BrowserDownload["state"] }) {
  switch (state) {
    case "progressing":
      return <Spinner className="size-3.5 shrink-0" />;
    case "completed":
      return <CircleCheckIcon className="text-success size-3.5 shrink-0" aria-hidden="true" />;
    case "cancelled":
    case "interrupted":
      return <CircleAlertIcon className="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />;
  }
}

/** 进行中显示已收 / 总量与百分比（总量未知时只显示已收；断线续传中如实说明），终态显示中文结局。 */
function downloadStatus(download: BrowserDownload): string {
  switch (download.state) {
    case "progressing":
      if (download.stalled) return "连接中断，正在重试";
      return download.totalBytes > 0
        ? `${formatByteSize(download.receivedBytes)} / ${formatByteSize(download.totalBytes)} · ${Math.floor((download.receivedBytes / download.totalBytes) * 100)}%`
        : formatByteSize(download.receivedBytes);
    case "completed":
      return "已完成";
    case "cancelled":
      return "已取消";
    case "interrupted":
      return "下载失败";
  }
}
