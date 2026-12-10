import { ATTACHMENT_ASSET_ID } from "@/lib/assistant/attachments/attachment-locator";
import { baseName } from "@/lib/files/file-name";
import { readBrowserPageDisplay } from "./browser-page-display";
import { readImageReadDisplay } from "./image-read-display";

/**
 * 一次调用产出的图片：附件 asset id、替代文本（读到的图片是路径，截图是网页标题）与名字。读到的图片另带
 * 工具给出的原路径（`path`），汇总缩略图据此对应回那个文件，右键、灯箱与调用详情是同一个对象（文件那一组动作）。
 *
 * `name` 是另存为与加进对话时的名字，只在这里定，汇总与调用详情共用，同一张图从哪里存都叫同一个名字；它可能带着外部文字
 * （网页标题、MCP 工具名），写成合法文件名在存盘时统一做（`imageFileName`）。
 */
export type CallImage = { assetId: string; alt: string; name: string; path?: string };

const NONE: readonly CallImage[] = [];

/**
 * 按展示类型列出一次调用的图片，汇总行与调用详情看到的是同一批图。
 *
 * 只认带图片的展示类型（`image-read` 读到的图、`browser-page` 的截图、`mcp-tool-result` 调用返回的图），
 * 按 `kind` 声明、不按工具名分支；失败的调用没有展示数据，自然不贡献图片。
 */
export function callImages(displayData: unknown): readonly CallImage[] {
  const kind = (displayData as { kind?: unknown } | null)?.kind;
  if (kind === "image-read") {
    const image = readImageReadDisplay(displayData);
    return image ? [{ assetId: image.assetId, alt: image.path, name: baseName(image.path), path: image.path }] : NONE;
  }
  if (kind === "browser-page") {
    const page = readBrowserPageDisplay(displayData);
    return page?.screenshot ? [{ assetId: page.screenshot, alt: page.title || page.url, name: page.title || "网页截图" }] : NONE;
  }
  if (kind === "mcp-tool-result") {
    const data = displayData as { images?: unknown; server_name?: unknown; tool_name?: unknown };
    const alt = `${String(data.server_name ?? "MCP")} / ${String(data.tool_name ?? "工具")}`;
    if (!Array.isArray(data.images)) return NONE;
    const ids = data.images.filter((id): id is string => typeof id === "string" && ATTACHMENT_ASSET_ID.test(id));
    const name = `${String(data.tool_name || "MCP")} 图片`;
    return ids.map((assetId, index) => ({ assetId, alt, name: ids.length > 1 ? `${name} ${index + 1}` : name }));
  }
  return NONE;
}
