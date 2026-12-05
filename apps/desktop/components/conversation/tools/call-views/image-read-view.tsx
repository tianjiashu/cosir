import { useMemo } from "react";
import { useAttachmentWorkspaceId } from "@/components/conversation/thread/attachment-context";
import { ImageStrip } from "@/components/image/image-strip";
import { attachmentContentUrl } from "@/lib/assistant/attachments/image-src";
import { readImageReadDisplay, type ImageReadDisplay } from "@/lib/assistant/tools/image-read-display";
import { OpenWorkspaceFileButton } from "../open-workspace-file-button";
import type { CallView } from "../call-view";

/** 读到的图片按对话图片的统一外观显示，路径放进悬停提示；地址按消息附件同一规则解析。 */
function ImageReadThumbnail({ image }: { image: ImageReadDisplay; }) {
  const workspaceId = useAttachmentWorkspaceId();
  const pictures = useMemo(
    () => [{ src: attachmentContentUrl(image.assetId, workspaceId), alt: image.path, title: image.path }],
    [image, workspaceId],
  );
  return <ImageStrip images={pictures} label="读取的图片" />;
}

/**
 * `image-read`：`read_file` 读到的是图片。行上写尺寸（规范化后的，即模型看到的），展开是缩略图（点开放大）。
 *
 * 缩略图是附件目录里的规范化副本；看原文件走行尾的「打开」，进文件浏览器的图片预览。读不成时后端返回错误
 * 观察、不带 `image-read`，由外壳显示原因。
 */
export const imageReadView: CallView = (data) => {
  const image = readImageReadDisplay(data);
  if (!image) return null;
  return {
    meta: `${image.width}×${image.height}`,
    detail: { render: () => <ImageReadThumbnail image={image} /> },
    actions: <OpenWorkspaceFileButton path={image.path} />,
  };
};
