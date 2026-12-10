import type { ConversationImage } from "@/lib/assistant/composer/conversation-item";
import { localFileCapsule, type FileCapsule, type RefCapsule } from "@/lib/assistant/capsules";
import { isSupportedImageFile, isUnsupportedImageFile, MAX_IMAGES_PER_MESSAGE } from "@/lib/assistant/attachments/attachment-upload";
import { desktopHost } from "@/lib/desktop-host";
import { LocalPath } from "@/lib/files/local-path";
import { workspaceDirectoryRef, workspaceFileRef } from "@/lib/workspace-references/ref-capsule";

export type ComposerFileProblem = {
  name: string;
  reason: "unsupported-image" | "local-path-required" | "add-failed" | "image-limit";
};

export type ComposerExternalFileResult<TItem> = {
  capsules: readonly TItem[];
  problems: readonly ComposerFileProblem[];
};

/** 输入框接纳的一项：拖放、粘贴、选择框给的 `File`，或「添加到对话」交来的对话里已有的图片。 */
export type ComposerIntake = File | ConversationImage;

type AcceptedComposerFile =
  | { kind: "image"; file: File }
  | { kind: "image-source"; image: ConversationImage }
  | { kind: "capsule"; capsule: FileCapsule | RefCapsule };

/**
 * 附件按钮、粘贴、拖放、「添加到对话」的图片共用的分类：支持的图片按字节上传（对话里已有的图片稍后按地址取字节）；
 * 其余文件必须有本机路径（后端按路径读取）。
 *
 * 路径落在当前工作区里（`workspaceRoot`，按 `LocalPath` 的口径比较）的文件成为 `<ref>` 工作区引用而不是 `<file>`：
 * 对模型与界面它就是工作区里的那个文件，能点开、能定位；从应用里把文件拖进输入框（宿主系统拖动落下的同样是带路径的
 * `File`）也走这里。图片不换：图片进附件模型才看得见。拖进来的是目录时 `File` 认不出，按文件处理，与 `<file>` 一致。
 *
 * 没有路径的普通文件只会是内存里的数据（如剪贴板里复制的内容、浏览器开发模式），只能拒绝。
 */
export function classifyComposerExternalFiles(items: readonly ComposerIntake[], workspaceRoot: string | null) {
  const accepted: AcceptedComposerFile[] = [];
  const problems: ComposerFileProblem[] = [];
  const root = workspaceRoot ? LocalPath.parse(workspaceRoot) : null;

  for (const item of items) {
    if (!(item instanceof File)) {
      accepted.push({ kind: "image-source", image: item });
    } else if (isUnsupportedImageFile(item)) {
      problems.push({ name: item.name, reason: "unsupported-image" });
    } else if (isSupportedImageFile(item)) {
      accepted.push({ kind: "image", file: item });
    } else {
      const path = desktopHost?.files.pathOf(item) ?? "";
      if (path) accepted.push({ kind: "capsule", capsule: pathCapsule(path, root) });
      else problems.push({ name: item.name, reason: "local-path-required" });
    }
  }

  return { accepted, problems };
}

/** 本机路径的胶囊：在工作区里为工作区引用（工作区根本身是根目录引用），否则为本机文件。 */
function pathCapsule(path: string, root: LocalPath | null): FileCapsule | RefCapsule {
  const relative = root ? LocalPath.parse(path)?.relativeTo(root) ?? null : null;
  if (relative === null) return localFileCapsule(path, false);
  return relative ? workspaceFileRef(relative) : workspaceDirectoryRef("");
}

export function summarizeComposerFileProblems(problems: readonly ComposerFileProblem[]): string | null {
  if (problems.length === 0) return null;
  const unsupportedCount = problems.filter((problem) => problem.reason === "unsupported-image").length;
  const pathCount = problems.filter((problem) => problem.reason === "local-path-required").length;
  const failedCount = problems.filter((problem) => problem.reason === "add-failed").length;
  const limitCount = problems.filter((problem) => problem.reason === "image-limit").length;
  return [
    unsupportedCount > 0 && `图片附件仅支持 JPEG、PNG、GIF、WebP，已跳过 ${unsupportedCount} 个文件。`,
    pathCount > 0 && `${pathCount} 个文件不是本机文件（如剪贴板中的内容），无法作为附件。`,
    failedCount > 0 && `${failedCount} 个附件添加失败，请重试。`,
    limitCount > 0 && `一条消息最多 ${MAX_IMAGES_PER_MESSAGE} 张图片，已跳过 ${limitCount} 张。`,
  ].filter(Boolean).join(" ");
}
