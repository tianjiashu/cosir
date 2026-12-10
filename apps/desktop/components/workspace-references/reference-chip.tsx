import { WorkspaceFileIcon } from "@/components/workspace-files/file-icon";
import { InlineToken } from "@/components/ui/inline-token";
import { CapsuleObject, useCapsuleOpening, type ChipMenu } from "@/components/composer/token-chips";
import { useOpenLink } from "@/components/links/use-open-link";
import type { RefCapsule } from "@/lib/assistant/capsules";
import type { WorkspaceLink } from "@/lib/links/resolve-link";
import {
  refDescription,
  refIsDirectory,
  refLineRange,
  refLocatorText,
  refName,
  refWorkspacePath,
} from "@/lib/workspace-references/ref-capsule";
import { useOpenWorkspacePath } from "./use-open-workspace-path";

/**
 * 工作区引用胶囊：输入框与已发送消息共用同一外观，消息里不传 `remove`；`menu` 见 `ChipMenu`。
 *
 * 胶囊是工作区路径对象（`WorkspaceLink`，带行号）：点击与对话里点链接同一个打开器（`useOpenLink`），行范围在文本阅读器里
 * 选中并居中，目录在文件树里展开定位；右键是文件那一组动作（添加到对话保留行号），可拖到访达。PDF 页码不在链接目标的
 * 形状里，点击改走工作区打开器带上页码，对象菜单里的「添加到对话」因此只带路径（见交付报告的待办）。
 *
 * 引用只是指针，不携带选取时的正文，文件删除后打开会按实际的「文件不存在」提示；确认不存在后打开入口置灰、不再是对象
 * （`useCapsuleOpening`），胶囊本身保留：它是用户自己加的引用。
 */
export function ReferenceChip({
  capsule,
  remove,
  disabled = false,
  menu = "own",
}: {
  capsule: RefCapsule;
  remove?: () => void;
  disabled?: boolean;
  menu?: ChipMenu;
}) {
  const links = useOpenLink("message");
  const files = useOpenWorkspacePath();
  const directory = refIsDirectory(capsule);
  const name = refName(capsule);
  const lines = refLineRange(capsule);
  const page = capsule.page !== undefined ? Number(capsule.page) : undefined;
  // 引用路径本身就是工作区相对路径（根目录为空串），不经 `resolve` 换算；没有工作区时打不开。
  const resolved: WorkspaceLink | null = links.workspaceRoot === null ? null
    : { kind: "workspace", path: refWorkspacePath(capsule), directory, ...(lines && !directory ? { lines } : {}) };
  const { link, open } = useCapsuleOpening(resolved, links, (target) => {
    if (page !== undefined && files) void files.openFile(target.path, { page });
    else links.open(target);
  });
  return (
    <CapsuleObject target={link && { kind: "link", target: link }} menu={menu} data-workspace-reference="true">
      <InlineToken
        icon={<WorkspaceFileIcon name={capsule.path} folder={directory} />}
        name={name}
        detail={refLocatorText(capsule)}
        description={refDescription(capsule)}
        preserveExtension={!directory}
        open={open(`查看引用 ${name}`) ?? { label: `查看引用 ${name}`, disabled: true, onClick: () => {} }}
        remove={remove ? { label: `移除引用 ${name}`, disabled, onClick: remove } : undefined}
      />
    </CapsuleObject>
  );
}
