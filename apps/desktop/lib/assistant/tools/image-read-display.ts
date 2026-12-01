import { ATTACHMENT_ASSET_ID } from "@/lib/assistant/attachments/attachment-locator";

/** `display_data.kind = "image-read"`：`read_file` 读到的一张图片（后端 `build_read_image_display_data`）。 */
export type ImageReadDisplay = {
  path: string;
  assetId: string;
  /** 规范化后的尺寸，即模型看到的尺寸。 */
  width: number;
  height: number;
};

/** 校验展示载荷；形状不对返回 null，由注册表回落纯行。图片地址只来自合法的附件 id。 */
export function readImageReadDisplay(value: unknown): ImageReadDisplay | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  if (data.kind !== "image-read" || typeof data.path !== "string") return null;
  if (typeof data.asset_id !== "string" || !ATTACHMENT_ASSET_ID.test(data.asset_id)) return null;
  if (typeof data.width !== "number" || typeof data.height !== "number") return null;
  return { path: data.path, assetId: data.asset_id, width: data.width, height: data.height };
}
