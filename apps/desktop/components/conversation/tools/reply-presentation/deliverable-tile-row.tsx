import { useQueryClient } from "@tanstack/react-query";
import { ImageOffIcon } from "lucide-react";

import { useImageGallery } from "@/components/image/image-gallery";
import { ImageStrip, type StripImage } from "@/components/image/image-strip";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { isUnreadableImage } from "@/lib/api/workspace-files";
import type { DeliverableEntry, DeliverableImageCard as DeliverableImageCardData } from "@/lib/assistant/turn/deliverable-layout";
import { useBackendRuntime } from "@/lib/backend/use-backend-runtime";
import { objectTargetRef, type ImageObjectTarget } from "@/lib/object-actions/object-targets";
import { baseName } from "@/lib/files/file-name";
import { cn } from "@/lib/utils";
import { confirmResourceFailure, fileResourceUrl, useResourceLoadFailure } from "@/lib/workspace-files/resources";
import { unavailableReason, useDeliverableFile, useDeliverableFiles, type DeliverableFileState, type DeliverableFileView, type DeliveredFileRef } from "@/components/deliverables/use-deliverable-file";

/** 方块与大图卡都是文件：布局只把文件排成方块（`isTile`），文件一定有来源。 */
function tileFile(view: DeliverableFileView): DeliveredFileRef {
  return view.file!;
}

/** 提示条与无障碍名称：方块上不写文件名，提示条给出说明与完整路径。 */
function imageLabel(caption: string | null, file: DeliveredFileRef): { alt: string; name: string; title: string } {
  const path = file.source.scope.displayPath(file.source.path);
  const name = baseName(path);
  return { alt: name, name, title: caption ? `${caption}\n${path}` : path };
}

/** 一张方块：图已经不在时给出原因。 */
function stripImage(entry: DeliverableEntry, view: DeliverableFileView, onStale: (file: DeliveredFileRef, src: string) => void): StripImage {
  const file = tileFile(view);
  const { state } = view;
  const version = state.info?.version;
  const src = version !== undefined ? fileResourceUrl(file.source, version) : undefined;
  // SVG 不经 Pillow：方块与灯箱都用原始地址。
  const previewSrc = src && entry.deliverable.type === "file" && entry.deliverable.kind === "image" ? fileResourceUrl(file.source, version!, "tile") : undefined;
  const unreadable = state.info !== null && isUnreadableImage(state.info);
  const unavailable = unavailableReason(state) ?? (unreadable ? "无法预览" : undefined);
  const { alt, name, title } = imageLabel(entry.deliverable.caption, file);
  return {
    src,
    previewSrc,
    alt,
    name,
    title,
    unavailable: unavailable && `${alt} · ${unavailable}`,
    onError: () => onStale(file, previewSrc ?? src!),
    file: file.location,
  };
}

/** 单张大图卡上图片显示不了的原因；能显示时为空。 */
function cardProblem(state: DeliverableFileState, failed: boolean): string | null {
  const reason = unavailableReason(state);
  if (reason) return reason;
  if (failed || (state.info !== null && isUnreadableImage(state.info))) return "无法预览";
  return null;
}

/**
 * 单张大图卡：按原图比例完整显示、不裁切，点开进灯箱看原图。尺寸与是否成卡由布局按交付记录定好（`deliverableGroups`），
 * 这里不再判定：文件信息还没读到时先占好同样大小的框；图被删、无法访问或加载失败时在同一个框里说明原因，高度不跳。
 */
export function DeliverableImageCard({ card }: { card: DeliverableImageCardData }) {
  useBackendRuntime();
  const view = useDeliverableFile(card.entry.deliverable);
  const { state } = view;
  const file = tileFile(view);
  const version = state.info?.version;
  const src = version !== undefined ? fileResourceUrl(file.source, version) : undefined;
  const cardSrc = version !== undefined ? fileResourceUrl(file.source, version, "card") : undefined;
  const failure = useResourceLoadFailure(file.source, cardSrc);
  const problem = cardProblem(state, failure.failed);
  const image: StripImage = { src, ...imageLabel(card.entry.deliverable.caption, file) };
  // 右键、拖出与灯箱用原图与它对应的文件（卡上显示的是 `card` 尺寸的预览）；拖出得到文件本身。
  const object: ImageObjectTarget | null = problem || !src ? null : { kind: "image", src, name: image.name, file: file.location };
  const gallery = useImageGallery([object ? { ...image, object } : image]);
  const drag = useObjectDrag(object);
  const frame = "bg-muted/40 border-border/70 block max-w-full overflow-hidden rounded-lg border";
  if (!object)
    return (
      <div data-slot="deliverable-image-card" data-unavailable={problem ? "true" : undefined} title={problem ? `${image.alt} · ${problem}` : image.title} style={card.size} className={cn(frame, "relative")}>
        {problem && (
          <span className="text-muted-foreground absolute inset-0 m-auto flex flex-col items-center justify-center gap-1 text-xs">
            <ImageOffIcon className="size-6" aria-hidden />
            {problem}
          </span>
        )}
      </div>
    );
  return (
    <>
      <button
        ref={objectTargetRef(object)}
        {...drag}
        type="button"
        data-slot="deliverable-image-card"
        aria-label={`预览图片 ${image.alt}`}
        title={image.title}
        onClick={() => gallery.open(0)}
        style={card.size}
        className={cn(frame, "focus-visible:ring-ring cursor-zoom-in outline-none focus-visible:ring-2")}
      >
        <img src={cardSrc} alt={image.alt} decoding="async" onError={failure.onError} className="block size-full object-contain" />
      </button>
      {gallery.lightbox}
    </>
  );
}

/**
 * 交付物里的一组图片（位图与 SVG，工作区内外一样）：复用 `ImageStrip`，方块用 `preview=tile` 小图、灯箱用原图。资源地址带
 * 现读的版本；加载失败时经 `confirmResourceFailure` 判定（版本过期就换新地址），破图标由方块按地址自己显示。
 * 图被删或无法访问时保持方块、换中性图标，高度不变。只有一张且能成卡时由布局交给 `DeliverableImageCard`。
 */
export function DeliverableTileRow({ entries }: { entries: readonly DeliverableEntry[] }) {
  useBackendRuntime();
  const client = useQueryClient();
  const views = useDeliverableFiles(entries.map((entry) => entry.deliverable));
  const onStale = (file: DeliveredFileRef, src: string) => void confirmResourceFailure(client, file.source, src);
  const images = entries.map((entry, index) => stripImage(entry, views[index], onStale));
  return <ImageStrip images={images} label="交付的图片" />;
}
