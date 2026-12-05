import type { ReactNode, RefObject } from "react";
import { SearchIcon, XIcon } from "lucide-react";

import { InputGroup, InputGroupAddon } from "@/components/ui/input-group";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { READING_ROW_CLASS } from "@/components/workspace-files/reading-toolbar";
import { fileBrowser, useFileBrowserStore } from "@/lib/files/file-browser-store";
import { formatKeys } from "@/lib/keyboard/shortcuts";
import { cn } from "@/lib/utils";
import { FileBrowserMenu } from "./ignored-items-dialog";

/**
 * 文件浏览器目录栏的第一行（两种来源共用）：目录开关 · 文件名搜索框 · 来源自己的控件（本机的上级文件夹与在文件夹中显示）·
 * 「更多」菜单（管理忽略项）。搜索框的文字存在 `file-browser-store`，改字即撤销已提交的搜索，按 Enter 才提交。
 * 根的名字不在这一行：目录树的根节点已经写了一次。
 */
export function FileNameSearchBar({ browserKey, toggle, controls, inputRef, onManageIgnored }: {
  browserKey: string;
  toggle: ReactNode;
  controls?: ReactNode;
  inputRef: RefObject<HTMLInputElement | null>;
  onManageIgnored: () => void;
}) {
  const query = useFileBrowserStore((s) => fileBrowser(s.byKey, browserKey).searchText);
  const patch = useFileBrowserStore((s) => s.patch);
  const clear = () => patch(browserKey, { searchText: "", searchRequest: null });
  return (
    <form
      className={cn(READING_ROW_CLASS, "gap-0.5")}
      onSubmit={(event) => {
        event.preventDefault();
        const committed = query.trim();
        if (committed) useFileBrowserStore.getState().searchFilename(browserKey, committed);
      }}
    >
      {toggle}
      <InputGroup className="mr-1 h-8 min-w-0 flex-1">
        <input
          ref={inputRef}
          data-slot="input-group-control"
          className="min-w-0 flex-1 bg-transparent text-sm outline-none"
          aria-label="搜索文件名"
          placeholder={`搜索文件名或路径，${formatKeys("enter")} 查找`}
          value={query}
          onChange={(e) => patch(browserKey, { searchText: e.target.value, searchRequest: null })}
          onKeyDown={(e) => {
            if (e.key === "Escape") clear();
          }}
        />
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
        {query && (
          <InputGroupAddon align="inline-end">
            <TooltipIconButton
              type="button"
              tooltip="清空搜索，返回目录"
              aria-label="清空文件名搜索"
              className="size-6"
              onClick={clear}
            >
              <XIcon />
            </TooltipIconButton>
          </InputGroupAddon>
        )}
      </InputGroup>
      {controls}
      <FileBrowserMenu onManage={onManageIgnored} />
    </form>
  );
}
