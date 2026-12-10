import { IMAGE_LOCATOR } from "@/lib/assistant/attachments/attachment-locator";
import { getApiBaseUrl } from "@/lib/http/client";

/** 附件的内容地址：附件库是系统级的，只按 asset id 寻址。 */
export const attachmentContentUrl = (assetId: string): string =>
  `${getApiBaseUrl()}/attachments/${assetId}/content`;

/** 把 Transport 图片定位（`cosir-attachment://<asset id>`）解析为可显示地址；data/blob/http(s) 原样放行，其余为 undefined。 */
export const resolveTransportImageSrc = (src: string): string | undefined => {
  const assetId = src.match(IMAGE_LOCATOR)?.[1];
  if (assetId) return attachmentContentUrl(assetId);
  return /^(?:data:|blob:|https?:\/\/)/i.test(src) ? src : undefined;
};

/**
 * 按显示地址取一张图的原图字节，包成 `File`（类型取响应的 MIME），交给输入框与拖放、粘贴同一条图片接纳链路。
 * 地址是应用自己的资源（附件、工作区文件）或 data/blob，同源可读；读失败抛错，由调用方记为添加失败。
 */
export async function fetchImageFile(src: string, name: string): Promise<File> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`读取图片失败：HTTP ${response.status}`);
  const blob = await response.blob();
  return new File([blob], name, { type: blob.type });
}
