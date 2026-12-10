import { ImageStrip } from "@/components/image/image-strip";
import { attachmentContentUrl } from "@/lib/assistant/attachments/image-src";
import { readImageReadDisplay, type ImageReadDisplay } from "@/lib/assistant/tools/image-read-display";
import { baseName } from "@/lib/files/file-name";
import { OpenFileButton } from "../open-file-button";
import { useToolFileTarget } from "../tool-file-link";
import type { CallView } from "../call-view";

/**
 * 读到的图片按对话图片的统一外观显示，路径放进悬停提示；地址按消息附件同一规则解析。
 *
 * 缩略图对应着读的那个文件（`file`，与行尾「打开」同一个目标，经 `useToolFileTarget`），右键与灯箱在图片那一组之外还有
 * 文件那一组（复制文件、在 Finder 中显示……）、方块可拖出；文件打不开（没有工作区、确认不存在）时只剩图片那一组。
 * `name`（另存为、加进对话时的文件名）取文件名。
 */
function ImageReadThumbnail({ image }: { image: ImageReadDisplay; }) {
  const { target } = useToolFileTarget(image.path);
  const pictures = [{ src: attachmentContentUrl(image.assetId), alt: image.path, title: image.path, name: baseName(image.path), file: target ?? undefined }];
  return <ImageStrip images={pictures} label="读取的图片" />;
}

/**
 * `image-read`：`read_file` 读到的是图片。行上写尺寸（规范化后的，即模型看到的），只看了一块时前面标「局部」，
 * 展开是缩略图（点开放大）。
 *
 * 缩略图是附件库里的规范化视图（只看一块时就是那一块）；看原文件走行尾的「打开」，进文件浏览器的图片预览。读不成时后端返回错误
 * 观察、不带 `image-read`，由外壳显示原因。
 */
export const imageReadView: CallView = (data) => {
  const image = readImageReadDisplay(data);
  if (!image) return null;
  return {
    meta: image.region ? `局部 · ${image.width}×${image.height}` : `${image.width}×${image.height}`,
    detail: { render: () => <ImageReadThumbnail image={image} /> },
    actions: <OpenFileButton path={image.path} />,
  };
};
