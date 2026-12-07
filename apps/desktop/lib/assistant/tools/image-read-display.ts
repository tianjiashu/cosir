import { ATTACHMENT_ASSET_ID } from "@/lib/assistant/attachments/attachment-locator";

/** `displayData.kind = "image-read"`：`read_file` 读到的一张图片（后端 `build_read_image_displayData`）。 */
export type ImageReadDisplay = {
  path: string;
  assetId: string;
  /** 规范化后的尺寸，即模型看到的尺寸。 */
  width: number;
  height: number;
  /** 只看了原图的一块时，这一块在原图上的位置（原图像素）；整张为 null。 */
  region: ImageRegion | null;
};

export type ImageRegion = { x: number; y: number; width: number; height: number };

function readRegion(value: unknown): ImageRegion | null {
  if (typeof value !== "object" || value === null) return null;
  const { x, y, width, height } = value as Record<string, unknown>;
  return [x, y, width, height].every((n) => typeof n === "number")
    ? { x: x as number, y: y as number, width: width as number, height: height as number }
    : null;
}

/** 校验展示载荷；形状不对返回 null，由注册表回落纯行。图片地址只来自合法的附件 id。 */
export function readImageReadDisplay(value: unknown): ImageReadDisplay | null {
  if (typeof value !== "object" || value === null) return null;
  const data = value as Record<string, unknown>;
  if (data.kind !== "image-read" || typeof data.path !== "string") return null;
  if (typeof data.asset_id !== "string" || !ATTACHMENT_ASSET_ID.test(data.asset_id)) return null;
  if (typeof data.width !== "number" || typeof data.height !== "number") return null;
  return { path: data.path, assetId: data.asset_id, width: data.width, height: data.height, region: readRegion(data.region) };
}
