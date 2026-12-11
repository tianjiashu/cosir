import { UserFacingError } from "@/lib/errors/user-facing-error";
import { frontendLog } from "@/lib/logging/frontend-log";

/**
 * 按显示地址读一张图的原图字节，类型取响应的 MIME。复制图片、另存为、作为图片添加到对话都从这里取，界面上看得见的图
 * 就读得到：应用自己的资源（附件、工作区文件）与 data / blob 同源可读；本机网页的图片（开发服务的截图等）由宿主放行
 * 跨源读取（`electron/main/renderer-request-policy.ts`），没有宿主的浏览器开发里要对方自己许可。
 *
 * 读不到时抛 `UserFacingError`：图片不一定来自应用后端，原始的网络错误会被 `userErrorMessage` 说成连不上后端；
 * 原始错误在这里记日志，调用方只管提示。
 */
export async function readImage(src: string): Promise<Blob> {
  try {
    const response = await fetch(src);
    if (!response.ok) throw new Error(`读取图片失败：HTTP ${response.status}`);
    return await response.blob();
  } catch (error) {
    // data 地址就是图片本身，不写进日志。
    void frontendLog("WARNING", "image_read_failed", "读取原图失败", { data: { src: src.startsWith("data:") ? "data:" : src }, error });
    throw new UserFacingError("读取图片失败，图片可能已不在，或提供它的服务已停止");
  }
}
