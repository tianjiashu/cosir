import type { FileCapsule, RefCapsule } from "@/lib/assistant/capsules";
import { classifyComposerExternalFiles, type ComposerExternalFileResult, type ComposerIntake } from "./composer-external-files";
import type { ComposerImages } from "./composer-images";
import { isSupportedImageFile } from "@/lib/assistant/attachments/attachment-upload";
import { readImage } from "@/lib/image/read-image";
import { frontendLog } from "@/lib/logging/frontend-log";

/**
 * 所有附件入口共用分类与接纳顺序。本机普通文件直接成为 `<file>` 胶囊，落在当前工作区里的成为 `<ref>`（路径就是
 * 正文里的指针，后端按路径读取，前端不再登记附件元数据）；图片交给宿主添加，对话里已有的图片（「添加到对话」交来的
 * 地址）先取原图字节再走同一条路，超出单条消息图片上限（见 `ComposerImages`）的按顺序跳过并记为
 * 问题。每个异步步骤后确认原编辑会话仍存在，避免迟到结果写入另一草稿。
 */
export async function addComposerFiles(
  items: readonly ComposerIntake[],
  port: { images: Pick<ComposerImages, "full" | "addIfRoom">; isCurrent: () => boolean; workspaceRoot: string | null },
): Promise<ComposerExternalFileResult<FileCapsule | RefCapsule>> {
  const { accepted, problems } = classifyComposerExternalFiles(items, port.workspaceRoot);
  const capsules: (FileCapsule | RefCapsule)[] = [];
  for (const item of accepted) {
    if (!port.isCurrent()) return { capsules: [], problems: [] };
    if (item.kind === "capsule") {
      capsules.push(item.capsule);
      continue;
    }
    const name = item.kind === "image" ? item.file.name : item.image.name;
    // 已满就不必取字节；余量最终由 `addIfRoom` 判定。
    if (port.images.full) {
      problems.push({ name, reason: "image-limit" });
      continue;
    }
    try {
      let file: File;
      if (item.kind === "image") file = item.file;
      else {
        const bytes = await readImage(item.image.src);
        file = new File([bytes], name, { type: bytes.type });
        if (!port.isCurrent()) return { capsules: [], problems: [] };
        // 对话里的图片可能是附件协议不收的格式（如回复里的 SVG），取到字节才知道。
        if (!isSupportedImageFile(file)) {
          problems.push({ name, reason: "unsupported-image" });
          continue;
        }
      }
      if (!(await port.images.addIfRoom(file))) problems.push({ name, reason: "image-limit" });
    } catch (error) {
      problems.push({ name, reason: "add-failed" });
      void frontendLog("ERROR", "composer_attachment_intake_failed", "添加图片附件失败", {
        data: { name, source: item.kind === "image" ? "file" : "conversation", contentType: item.kind === "image" ? item.file.type : undefined },
        error,
      });
    }
  }
  return { capsules, problems };
}
