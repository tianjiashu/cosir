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
