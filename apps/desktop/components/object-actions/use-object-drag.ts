import type { DragEvent } from "react";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { canDragOut, startFileDrag } from "@/lib/desktop-host/file-transfer";
import { FileEntryActions } from "@/lib/files/file-entry-actions";
import type { ObjectTarget } from "@/lib/object-actions/object-targets";

/** 可拖元素要展开的属性：不可拖时 `draggable` 为假、没有处理函数，页面自己的拖动（拖选文字）照常。 */
export type ObjectDragProps = { draggable: boolean; onDragStart?: (event: DragEvent<HTMLElement>) => void };

/**
 * 把本机文件拖到访达、聊天软件或其他应用（拖回自己的窗口同样得到带路径的文件）：dragstart 里交给宿主发起系统拖动
 * （`startFileDrag`）。`paths` 在开始拖时才求（目录树多选时取整组的绝对路径，不在每次渲染里算）；为 null 表示这个元素
 * 不是文件，没有桌面宿主时同样不可拖。
 */
export function fileDragProps(paths: (() => string[]) | null): ObjectDragProps {
  if (!paths || !canDragOut()) return { draggable: false };
  return { draggable: true, onDragStart: (event) => startFileDrag(event, paths()) };
}

/**
 * 对象的拖动：指向文件或目录的对象（工作区路径、本机路径、本机网页文件、对应着文件的图片）拖出的是这个文件本身，定位规则
 * 与菜单的文件那一组相同（`FileEntryActions.locate`，工作区路径按当前工作区）；网址、没有文件的图片与 null 不可拖。
 */
export function useObjectDrag(target: ObjectTarget | null): ObjectDragProps {
  const workspaceScope = useAddToConversation()?.fileScope ?? null;
  const link = target?.kind === "image" ? target.file : target?.target ?? null;
  const located = link && FileEntryActions.locate(link, workspaceScope, target?.kind === "link" ? target.directory ?? false : false);
  return fileDragProps(located && (() => [located.scope.absolutePath(located.entry.path)]));
}
