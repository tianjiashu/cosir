import { useState, type DragEvent } from "react";
import { FolderDownIcon, FolderPlusIcon, Loader2Icon } from "lucide-react";

import { desktopHost } from "@/lib/desktop-host";
import { cn } from "@/lib/utils";

type WorkspaceDropZoneProps = {
  /** 经系统目录选择添加（`useWorkspaceActions.addWorkspaceFromFolder`）。 */
  onAddWorkspace: () => Promise<boolean>;
  /** 用拖入文件夹的路径添加（`useWorkspaceActions.addWorkspaceAt`）。 */
  onAddWorkspaceAt: (rootPath: string) => Promise<boolean>;
  addingWorkspace: boolean;
};

/**
 * 还没有工作区时新会话页输入框位置上的添加入口：拖入一个文件夹，或点击打开系统目录选择。
 *
 * 和输入框同形状同位置，添加成功后页面转到新工作区的会话，原地换成输入框。拖放只在这里生效：有工作区以后
 * 往输入框拖文件是加附件，两种语义不混在同一块区域。这里只挡掉一眼能看出的错误（拖了多个、拖的不是文件夹、
 * 拿不到本机路径），提示留在框里；路径能否作为工作区由后端校验，失败经添加流程的全局提示呈现。
 */
export function WorkspaceDropZone({ onAddWorkspace, onAddWorkspaceAt, addingWorkspace }: WorkspaceDropZoneProps) {
  const [dragging, setDragging] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const acceptsDrag = (event: DragEvent) => !addingWorkspace && event.dataTransfer.types.includes("Files");

  const handleDrop = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setDragging(false);
    if (addingWorkspace) return;
    const folder = droppedFolder(event.dataTransfer);
    if (typeof folder === "string") {
      setProblem(null);
      void onAddWorkspaceAt(folder);
    } else {
      setProblem(folder.problem);
    }
  };

  return (
    <button
      type="button"
      // 可见文字随拖放状态变化，名称固定，屏幕阅读器与测试按它找到这块区域。
      aria-label="添加工作区：拖入文件夹，或点击选择"
      disabled={addingWorkspace}
      onClick={() => {
        setProblem(null);
        void onAddWorkspace();
      }}
      onDragEnter={(event) => {
        if (!acceptsDrag(event)) return;
        event.preventDefault();
        setDragging(true);
        setProblem(null);
      }}
      onDragOver={(event) => {
        if (!acceptsDrag(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        // 在子元素之间移动也会触发 dragleave，只有真正离开整块区域才算。
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={handleDrop}
      className={cn(
        "focus-ring flex h-28 w-full flex-col items-center justify-center gap-1.5 rounded-3xl border text-sm transition-colors",
        dragging
          ? "border-brand bg-brand/10 text-foreground border-solid"
          : "border-foreground/20 text-muted-foreground hover:border-foreground/40 hover:text-foreground border-dashed",
      )}
    >
      {addingWorkspace ? (
        <><Loader2Icon aria-hidden="true" className="size-5 animate-spin" />正在添加工作区…</>
      ) : dragging ? (
        <><FolderDownIcon aria-hidden="true" className="size-5" />松开以添加工作区</>
      ) : (
        <>
          <FolderPlusIcon aria-hidden="true" className="size-5" />
          拖入文件夹，或点击选择
          {problem && <span role="alert" className="text-destructive text-xs">{problem}</span>}
        </>
      )}
    </button>
  );
}

/**
 * 从拖放数据里认出唯一一个本机文件夹的路径，认不出时给出放进框里的提示。
 *
 * 是不是目录只能经 `webkitGetAsEntry` 判断（`File` 本身分不出目录）；路径经宿主取得，浏览器开发模式拿不到。
 */
function droppedFolder(transfer: DataTransfer): string | { problem: string } {
  const items = [...transfer.items].filter((item) => item.kind === "file");
  if (items.length !== 1) return { problem: "一次添加一个文件夹" };
  const item = items[0]!;
  if (!item.webkitGetAsEntry()?.isDirectory) return { problem: "只能添加文件夹" };
  const file = item.getAsFile();
  const path = file && desktopHost ? desktopHost.files.pathOf(file) : "";
  return path || { problem: "只能在桌面应用中添加工作区" };
}
