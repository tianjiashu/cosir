import { useQuery } from "@tanstack/react-query";
import { useMemo, type ComponentProps, type ReactNode } from "react";
import type { ExtraProps } from "streamdown";

import { useImageGallery } from "@/components/image/image-gallery";
import { useInsideMarkdownLink, useMarkdownLinkScope } from "@/components/links/markdown-links";
import type { LinkSource } from "@/components/links/use-open-link";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { isUnreadableImage } from "@/lib/api/workspace-files";
import { useDockContentVisible } from "@/lib/dock/dock-content-visibility";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { baseName } from "@/lib/files/file-name";
import { FileSource } from "@/lib/files/file-scope";
import { useWatchedPaths } from "@/lib/files/file-watch-store";
import type { LocalPathLink, WebLink, WorkspaceLink } from "@/lib/links/resolve-link";
import { objectTargetRef, type ImageObjectTarget } from "@/lib/object-actions/object-targets";
import { fileInfoQueryOptions } from "@/lib/query/query-options";
import { EXCERPT_IMAGE } from "@/lib/text-selection/excerpt-blocks";
import { fileReadProblem } from "@/lib/workspace-files/read-problem";
import { cn } from "@/lib/utils";
import { useFileResourceSrc, useResourceLoadFailure } from "@/lib/workspace-files/resources";

type MarkdownImageProps = ComponentProps<"img"> & ExtraProps & { linkSource: LinkSource };

/**
 * Markdown 里的图片（对话回复与文档预览共用，渲染面在 `markdown-surface.tsx` 里各包一层给出 `linkSource`）。
 *
 * 地址按与链接相同的规则解析（同一个链接作用域、同一个打开器，相对路径按文档目录）：
 * - 工作区或本机文件：经应用的文件资源地址显示（与文件浏览器同一份文件信息缓存与监听，文件改了随之换图），点开灯箱，
 *   登记为对应着这个文件的图片对象——右键、灯箱工具栏与拖出都有图片与文件两组动作。工作区路径按打开器的工作区读
 *   （`opener.fileScope`，与点击链接打开的是同一个工作区）。
 * - 本机回环地址的网页图片（开发服务的截图等）：界面可以直接加载，照常显示、点开灯箱，只有图片那一组动作。
 *   其他网站的图片在清洗后已换成链接（`remote-image-links.ts`），到不了这里。
 * - 解析不出来的（没有工作区时的相对路径、其他协议）：只写一行说明，不放一个破图。
 *
 * 显示出来的图片与文字不混在一起交出去：复制回复时不带图片（`rendered-prose.ts`），选区含图时不能摘录（`EXCERPT_IMAGE`）；
 * 图片有自己的复制、另存与添加到对话。
 *
 * 组件身份恒定，会变的打开器与工作区从 context 读（理由见 `StaticMarkdown`）。
 */
export function MarkdownImage({ src, alt, node, linkSource }: MarkdownImageProps) {
  void node; // hast 节点只供渲染器内部使用，不能透传成 DOM 属性。
  const { opener, documentDir } = useMarkdownLinkScope();
  const target = typeof src === "string" ? opener.resolve(src, documentDir) : null;
  const label = alt ?? "";
  if ((target?.kind === "workspace" && !target.directory) || target?.kind === "local-path") {
    const source = FileSource.of(target, opener.fileScope);
    if (source) return <FileImage file={target} source={source} alt={label} linkSource={linkSource} />;
  }
  if (target?.kind === "web" && target.reach === "local") return <LocalWebImage target={target} alt={label} linkSource={linkSource} />;
  return <ImageStatus>图片未显示：{label || String(src ?? "")}</ImageStatus>;
}

/** 工作区或本机文件里的图片：先读文件信息拿版本（资源地址按版本寻址），读不到时说明原因。 */
function FileImage({ file, source, alt, linkSource }: { file: WorkspaceLink | LocalPathLink; source: FileSource; alt: string; linkSource: LinkSource }) {
  const { path } = source;
  // 所在内容看不见时不登记监听（同 `WorkspaceFilesSurface`）；停靠区之外（对话线程）恒可见。
  useWatchedPaths(useDockContentVisible() ? source.scope : null, [path]);
  const metadata = useQuery(fileInfoQueryOptions(source));
  const src = useFileResourceSrc(source, metadata.data?.version);
  const failure = useResourceLoadFailure(source, src);
  if (metadata.error)
    // 引用的图片不在是常见的内容过期，不是故障：灰字说明即可，文件恢复时随文件监听自动出现。
    return fileReadProblem(metadata.error) === "missing-file" ? (
      <ImageStatus>图片不存在：{path}</ImageStatus>
    ) : (
      <ImageStatus alert>{userErrorMessage(metadata.error, "图片读取失败")}</ImageStatus>
    );
  if (failure.failed || (metadata.data !== undefined && isUnreadableImage(metadata.data)))
    return <ImageStatus alert>无法预览这张图片：{path}</ImageStatus>;
  if (!src) return <ImageStatus>图片加载中…</ImageStatus>;
  return (
    <BodyImage
      object={{ kind: "image", src, name: baseName(path), file }}
      alt={alt}
      title={source.scope.displayPath(path)}
      linkSource={linkSource}
      onError={() => void failure.onError()}
    />
  );
}

/** 图片显示不出来时占它位置的一行说明：是界面的话，不是回复的正文，复制与摘录都不带（`PROSE_CHROME_SELECTOR`）。 */
function ImageStatus({ alert = false, children }: { alert?: boolean; children: ReactNode }) {
  return <span data-image-status="" role={alert ? "alert" : undefined} className={alert ? undefined : "text-muted-foreground"}>{children}</span>;
}

/** 本机回环地址上的图片：地址就是原图，名字取地址路径的最后一段。 */
function LocalWebImage({ target, alt, linkSource }: { target: WebLink; alt: string; linkSource: LinkSource }) {
  const name = new URL(target.url).pathname.split("/").at(-1) || alt || "图片";
  return <BodyImage object={{ kind: "image", src: target.url, name, file: null }} alt={alt} title={target.url} linkSource={linkSource} />;
}

type BodyImageProps = { object: ImageObjectTarget; alt: string; title: string; linkSource: LinkSource; onError?: () => void };

/** 限高：正文里的大图（截图、长图）不该占满一屏，完整的原图点开在灯箱里看。 */
const IMAGE_CLASS = "h-auto max-h-96 max-w-full rounded-md object-contain";

/**
 * 正文图片按所在位置二选一：在链接里（`[![图](图)](链接)`）只显示，交互归外层链接，与网站图片在链接里只留文字同一条规则
 * （`remote-image-links.ts`）；其余可点开放大。不可拖，是为了让拖动落到外层链接上（图片默认自己可拖）；排成行内块，
 * 链接前的目标图标才与图片同一行。
 */
function BodyImage(props: BodyImageProps) {
  if (!useInsideMarkdownLink()) return <PreviewableImage {...props} />;
  const { object, alt, onError } = props;
  return <img {...EXCERPT_IMAGE} src={object.src} alt={alt || object.name} decoding="async" draggable={false} onError={onError} className={cn("inline-block align-bottom", IMAGE_CLASS)} />;
}

/**
 * 可点开放大的正文图片：按原图比例显示、不超过正文宽度，点开是只有这一张的灯箱。整块是按钮（键盘可达），登记为图片对象，
 * 对应着文件时可拖出（`useObjectDrag`）。
 */
function PreviewableImage({ object, alt, title, linkSource, onError }: BodyImageProps) {
  const images = useMemo(() => [{ src: object.src, alt: alt || object.name, object }], [object, alt]);
  const gallery = useImageGallery(images, linkSource);
  const drag = useObjectDrag(object);
  return (
    <>
      <button
        ref={objectTargetRef(object)}
        {...drag}
        type="button"
        data-slot="markdown-image"
        aria-label={`预览图片 ${alt || object.name}`}
        title={title}
        onClick={() => gallery.open(0)}
        className="focus-visible:ring-ring inline-block max-w-full cursor-zoom-in rounded-md align-bottom outline-none focus-visible:ring-2"
      >
        <img {...EXCERPT_IMAGE} src={object.src} alt={alt || object.name} decoding="async" onError={onError} className={cn("block", IMAGE_CLASS)} />
      </button>
      {gallery.lightbox}
    </>
  );
}
