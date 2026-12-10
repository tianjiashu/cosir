import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ZoomInIcon, ZoomOutIcon } from "lucide-react";
import type { FileInfo } from "@/lib/api/workspace-files";
import { useFileResourceSrc, useResourceLoadFailure } from "@/lib/workspace-files/resources";
import { LoadingState } from "@/components/ui/state-panel";
import { Button } from "@/components/ui/button";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { WorkspaceFileScope, type FileSource } from "@/lib/files/file-scope";
import { objectTargetRef, type ImageObjectTarget } from "@/lib/object-actions/object-targets";
import { AddToChatButton } from "./add-to-chat-button";
import { ReadingToolbar, type ReadingNavigation } from "./reading-toolbar";

/**
 * 位图与 SVG 的渲染视图：缩放控件放进共用工具栏，尺寸与缩略说明放进「更多」。
 *
 * 资源接口对大图返回缩小图，所以「尺寸」与「100%」都按文件信息里的原图宽高（位图）算，不按 `<img>` 拿到的
 * 画面；SVG 没有原图宽高，退回画面尺寸。位图宽高为空（后端读不出）的情形由 `FilePreview` 在挂载前就转为
 * 「看不了的文件」；这里只在加载失败且重读后版本没变时经 `onUnviewable` 上报。
 *
 * 画面是一个图片对象（`ImageObjectTarget`，对应着这个文件）：右键（`ObjectContextMenu`）与工具栏「更多」是同一组
 * 图片动作——复制图片 · 另存为（按文件路径）· 作为图片添加到对话——再接文件那一组（`ObjectActions`）。工具栏上的
 * 「添加到对话」按钮仍加文件指针（与其他阅读器一致），作为图片加入走菜单。画面可拖出这个文件；预览本身
 * 就是放大查看，不再套灯箱。
 */
export function ImagePreview({
  info,
  navigation,
  view,
  onUnviewable,
}: {
  info: FileInfo;
  navigation: ReadingNavigation;
  view?: ReactNode;
  onUnviewable: (reason: string) => void;
}) {
  const src = useFileResourceSrc(navigation.source, info.version);
  const failure = useResourceLoadFailure(navigation.source, src);
  useEffect(() => {
    if (failure.failed) onUnviewable("这张图片的内容无法显示");
  }, [failure.failed, onUnviewable]);
  const [zoom, setZoom] = useState<number | null>(null);
  const [natural, setNatural] = useState({ width: 0, height: 0 });
  const size = info.width !== null && info.height !== null ? { width: info.width, height: info.height } : natural;
  const reduced = info.width !== null && natural.width > 0 && natural.width < info.width;
  const { source } = navigation;
  const object = useMemo<ImageObjectTarget | undefined>(
    () => (src ? { kind: "image", src, name: info.name, file: fileLink(source) } : undefined),
    [src, info.name, source],
  );
  // 拖出的是这个文件本身（到访达、聊天软件）。预览本身就是放大查看（缩放、右键与「更多」是完整动作），不再套灯箱。
  const drag = useObjectDrag(object ?? null);
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ReadingToolbar navigation={navigation} info={info} view={view} object={object}
        actions={<>
          <TooltipIconButton tooltip="缩小" aria-label="缩小" className="size-8 shrink-0"
            onClick={() => setZoom(Math.max(0.1, (zoom ?? 1) / 1.25))}>
            <ZoomOutIcon />
          </TooltipIconButton>
          <Button size="sm" variant="ghost" className="min-w-12 px-1 tabular-nums"
            title={zoom === null ? "按原始尺寸显示" : "适应面板"}
            onClick={() => setZoom(zoom === null ? 1 : null)}>
            {zoom === null ? "适应" : `${Math.round(zoom * 100)}%`}
          </Button>
          <TooltipIconButton tooltip="放大" aria-label="放大" className="size-8 shrink-0"
            onClick={() => setZoom(Math.min(8, (zoom ?? 1) * 1.25))}>
            <ZoomInIcon />
          </TooltipIconButton>
          <AddToChatButton source={navigation.source} />
        </>}
        details={<p>
          {size.width > 0 ? `${size.width} × ${size.height}` : "尺寸读取中"}
          {reduced && " · 大图缩略预览"}
        </p>}
      />
      <ObjectContextMenu linkSource="document" surface="image_preview" currentFile>
        <div className="flex min-h-0 flex-1 overflow-auto p-4" data-slot="image-preview">
          {src ? (
            <img
              ref={object ? objectTargetRef(object) : undefined}
              {...drag}
              src={src}
              alt={info.name}
              onError={() => void failure.onError()}
              onLoad={(event) =>
                setNatural({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                })
              }
              style={
                zoom === null
                  ? {
                      maxWidth: "100%",
                      maxHeight: "100%",
                      objectFit: "contain",
                      margin: "auto",
                    }
                  : {
                      width: size.width * zoom || undefined,
                      maxWidth: "none",
                      height: "auto",
                      alignSelf: "flex-start",
                    }
              }
            />
          ) : (
            <LoadingState className="m-auto" label="正在读取图片…" />
          )}
        </div>
      </ObjectContextMenu>
    </div>
  );
}

/** 预览的文件作为链接目标：图片对象据此定位文件，接上文件那一组动作（工作区文件按相对路径，本机文件按本机路径）。 */
function fileLink(source: FileSource): ImageObjectTarget["file"] {
  return source.scope instanceof WorkspaceFileScope
    ? { kind: "workspace", path: source.path, directory: false }
    : { kind: "local-path", path: source.path };
}
