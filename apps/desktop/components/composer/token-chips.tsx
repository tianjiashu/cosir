import type { ReactNode } from "react";
import { PuzzleIcon } from "lucide-react";

import { isDirectoryPath } from "@/lib/assistant/capsules";
import { baseName } from "@/lib/files/file-name";
import type { LinkTarget, LocalPathLink, WorkspaceLink } from "@/lib/links/resolve-link";
import { objectTargetRef, type ObjectTarget } from "@/lib/object-actions/object-targets";
import { InlineToken } from "@/components/ui/inline-token";
import { WorkspaceFileIcon } from "@/components/workspace-files/file-icon";
import { useOpenLink, type LinkOpener } from "@/components/links/use-open-link";
import { useReachableTarget } from "@/components/links/use-reachable-target";
import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";

type ChipRemove = { label: string; disabled?: boolean; onClick: () => void };

/**
 * 胶囊的右键菜单归谁：`own` 胶囊自己包一层对象右键菜单（输入框、排队条——外面没有内容面菜单；输入框编辑区的文字
 * 右键要留给宿主原生编辑菜单，所以只包胶囊、不包编辑区）；`surface` 外层内容面已经包着对象右键菜单（已发送消息的
 * `MessageContextMenu`），胶囊只登记对象，右键时由外层按命中取回，菜单里对象层之后还有消息层。不能两层都包：
 * 内层先打开并吞掉事件，外层的消息层就丢了。
 */
export type ChipMenu = "own" | "surface";

/**
 * 胶囊作为对象（`ObjectTarget`）：登记给右键菜单、可拖出（`useObjectDrag`），按 `menu` 决定菜单归谁。点击打开由
 * 胶囊自己的「打开」按钮做，与对象同一个目标。`target` 为 null（解析不出去处、已确认不存在）时只是普通胶囊：
 * 与链接「解析不出目标」同一个下场，不登记、不可拖、没有对象菜单。
 *
 * 登记的元素按「是不是对象」换 key：`objectTargetRef` 只在挂载时写入，元素复用时旧对象会留在登记表里。
 */
export function CapsuleObject({ target, menu, children, ...attributes }: {
  target: ObjectTarget | null;
  menu: ChipMenu;
  children: ReactNode;
  [attribute: `data-${string}`]: string;
}) {
  const drag = useObjectDrag(target);
  if (!target) return <span key="plain" {...attributes}>{children}</span>;
  const frame = <span key="object" ref={objectTargetRef(target)} {...drag} {...attributes}>{children}</span>;
  if (menu === "surface") return frame;
  return <ObjectContextMenu linkSource="message" surface="capsule">{frame}</ObjectContextMenu>;
}

/** 胶囊的打开目标：`link` 是可打开的目标（也是登记的对象），`open` 是胶囊上「打开」按钮的属性。 */
type CapsuleOpening<T> = { link: T | null; open: (label: string) => { label: string; disabled: boolean; onClick: () => void } | undefined };

/**
 * 胶囊的去处过一遍「已确认不存在」（`useReachableTarget`），与链接同一条规则：解析不出（当前界面打不开、越界）时没有
 * 「打开」；解析得出但已确认不存在时「打开」置灰、也不再是对象，胶囊本身保留（它是用户自己加的）。点了不存在的目标由
 * 打开器提示（工作区文件还给「查找同名文件」），之后才置灰。
 */
export function useCapsuleOpening<T extends LinkTarget>(resolved: T | null, links: LinkOpener, onOpen: (link: T) => void): CapsuleOpening<T> {
  const link = useReachableTarget(resolved, links.fileScope);
  return {
    link,
    open: (label) => resolved === null ? undefined : { label, disabled: link === null, onClick: () => { if (link) onOpen(link); } },
  };
}

/**
 * 胶囊里那个路径（本机文件、Skill 的 SKILL.md）的打开目标：与工具读写的文件同一套换算（`resolveToolPath`，按字面
 * 处理、不做 URL 解码），工作区内进文件浏览器，工作区外进本机标签，与对话里点链接同一个打开器（`useOpenLink`）。
 */
function useCapsulePath(path: string | undefined): CapsuleOpening<WorkspaceLink | LocalPathLink> {
  const links = useOpenLink("message");
  return useCapsuleOpening(path === undefined ? null : links.resolveToolPath(path), links, (link) => links.open(link));
}

/**
 * Skill 胶囊：输入框与已发送消息共用，消息里不传 `remove`。带 `path`（SKILL.md）时点击打开它、有文件菜单；
 * 没有路径的（按名称选的）只是名牌。
 */
export function SkillChip({ name, path, remove, disabled = false, menu = "own" }: {
  name: string;
  path?: string;
  remove?: ChipRemove;
  disabled?: boolean;
  menu?: ChipMenu;
}) {
  const { link, open } = useCapsulePath(path);
  return (
    <CapsuleObject target={link && { kind: "link", target: link }} menu={menu}>
      <InlineToken
        icon={<PuzzleIcon />}
        name={name}
        description={`Skill：${name}`}
        tone="skill"
        open={open(`查看 Skill ${name}`)}
        remove={remove && { ...remove, disabled: remove.disabled || disabled }}
      />
    </CapsuleObject>
  );
}

/**
 * 本机文件胶囊：输入框与已发送消息共用，名称从路径推导，目录按尾斜杠区分并显示文件夹图标。消息里不传 `remove`。
 * 点击打开这个路径（落在工作区内的归工作区「文件」），右键是文件那一组动作，可拖到访达。
 */
export function FileChip({ path, remove, disabled = false, menu = "own" }: {
  path: string;
  remove?: ChipRemove;
  disabled?: boolean;
  menu?: ChipMenu;
}) {
  const directory = isDirectoryPath(path);
  const name = `${baseName(path)}${directory ? "/" : ""}`;
  const { link, open } = useCapsulePath(path);
  return (
    <CapsuleObject target={link && { kind: "link", target: link, directory }} menu={menu}>
      <InlineToken
        icon={<WorkspaceFileIcon name={name} folder={directory} />}
        name={name}
        description={path}
        preserveExtension={!directory}
        open={open(`打开 ${name}`)}
        remove={remove && { ...remove, disabled: remove.disabled || disabled }}
      />
    </CapsuleObject>
  );
}
