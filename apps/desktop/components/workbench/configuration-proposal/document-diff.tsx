import { useMemo, useState } from "react";

import { MarkdownEditor } from "@/components/markdown-editor/markdown-editor";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { collapseUnchanged, lineDiff, type DiffRow } from "@/lib/configuration-proposal/line-diff";
import { cn } from "@/lib/utils";

type View = "changes" | "full" | "edit";

const VIEW_OPTIONS = [
  { value: "changes", label: "只看改动" },
  { value: "full", label: "全文" },
  { value: "edit", label: "编辑" },
] as const;

const ROW_CLASS: Record<DiffRow["kind"], string> = {
  same: "text-foreground/80",
  add: "bg-success/10 text-foreground",
  remove: "bg-destructive/10 text-muted-foreground line-through decoration-destructive/40",
  gap: "text-muted-foreground bg-muted/40 italic",
};

const ROW_MARK: Record<DiffRow["kind"], string> = { same: " ", add: "+", remove: "−", gap: "" };

/**
 * 文档条目（AGENTS.md、提示词、.fileignore）的审阅：按行 diff，可切换「只看改动 / 全文」，也可以直接编辑新内容。
 * 原文 `before` 是提议时的文件内容，只读；新内容 `after` 改动后交给 `onChange`（调用方写回条目 payload 并重算增删行数）。
 */
export function DocumentDiff({ before, after, readOnly, onChange }: {
  before: string;
  after: string;
  readOnly: boolean;
  onChange: (after: string) => void;
}) {
  const [view, setView] = useState<View>("changes");
  const lines = useMemo(() => lineDiff(before, after), [before, after]);
  const rows: DiffRow[] = useMemo(() => (view === "changes" ? collapseUnchanged(lines) : lines), [lines, view]);
  const options = readOnly ? VIEW_OPTIONS.filter((option) => option.value !== "edit") : VIEW_OPTIONS;
  return (
    <div className="flex min-h-0 flex-col gap-3">
      <SegmentedControl aria-label="文档查看方式" size="sm" value={view} options={options} onValueChange={setView} className="w-fit" />
      {view === "edit" ? (
        <div className="h-96">
          <MarkdownEditor value={after} onChange={onChange} ariaLabel="编辑提议的新内容" />
        </div>
      ) : rows.length === 0 ? (
        <p className="text-muted-foreground text-xs">文档是空的。</p>
      ) : (
        <ol data-slot="document-diff" aria-label="文档改动" className="border-border/60 overflow-x-auto rounded-lg border py-1 font-mono text-xs leading-5">
          {rows.map((row, index) => (
            <li key={index} data-diff={row.kind} className={cn("flex min-w-0 gap-2 px-3 whitespace-pre-wrap break-words", ROW_CLASS[row.kind])}>
              {row.kind === "gap" ? (
                <span className="font-sans">省略 {row.count} 行没有变化的内容</span>
              ) : (
                <>
                  <span aria-hidden="true" className={cn("w-3 shrink-0 select-none", row.kind === "add" && "text-success", row.kind === "remove" && "text-destructive")}>{ROW_MARK[row.kind]}</span>
                  <span className="sr-only">{row.kind === "add" ? "新增：" : row.kind === "remove" ? "删除：" : ""}</span>
                  <span className="min-w-0 flex-1">{row.text || " "}</span>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
