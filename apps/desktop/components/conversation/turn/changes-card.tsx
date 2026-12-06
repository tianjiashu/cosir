import { memo } from "react";
import { DeferredDetail } from "../tools/deferred-detail";
import { PencilLineIcon } from "lucide-react";
import { DisclosureChevron } from "@/components/ui/disclosure-chevron";
import { fileChangeTag } from "@/components/conversation/tools/call-views/file-changes-view";
import { DiffStat, FileDiff } from "@/components/conversation/tools/file-diff";
import type { ChangedFile, ChangesCard as ChangesCardLayout } from "@/lib/assistant/turn/turn-layout";
import { changesKey, fileKey, fileOperationsKey, useDisclosure, useDisclosureStore } from "@/lib/assistant/turn/disclosure-store";
import { cn } from "@/lib/utils";
import { SURFACE_CARD_CLASS } from "./turn-tokens";

export type ChangesCardProps = { card: ChangesCardLayout; sessionId: number; messageId: string };

/** 折叠时列出的行数。行高固定（`min-h-8` = 32px），高度上限按它算，展开按钮里的数字才和实际一致。 */
const COLLAPSED_ROWS = 8;
const COLLAPSED_LIST_CLASS = "max-h-64";

/** 卡片里每个数字都是净变化，口径一致，不和展开里的逐次操作混着看。 */
const TOTALS_TITLE = "本回合净增删行数；同一文件多次改动只按最终结果计一次";

type FileRowProps = { file: ChangedFile; sessionId: number; messageId: string };

/** 逐次操作历史：净变化之下的一层，改过不止一次时才有得看。 */
function OperationHistory({ file, sessionId, messageId }: FileRowProps) {
  const [open, setOpen] = useDisclosure(sessionId, fileOperationsKey(messageId, file.path), false);
  return <div className="pt-2">
    <button
      type="button"
      aria-expanded={open}
      onClick={() => setOpen(!open)}
      className="text-muted-foreground hover:text-foreground flex items-center gap-1.5 text-xs"
    >
      <DisclosureChevron open={open} className="size-3" />本回合 {file.operations.length} 次操作
    </button>
    <div hidden={!open}><DeferredDetail visible={open} render={() => <ol className="space-y-3 pt-2">
      {file.operations.map((operation) => {
        const { change } = operation;
        return <li key={`${operation.toolCallId}:${change.index}`}>
          <p className="text-muted-foreground mb-1 text-xs">
            {fileChangeTag(change.status)}<DiffStat insertions={change.insertions} deletions={change.deletions} className="ml-1 inline" />
          </p>
          <FileDiff patch={change.patch} path={change.path} />
        </li>;
      })}
    </ol>} /></div>
  </div>;
}

function FileHistory({
  file,
  sessionId,
  messageId,
  onOpen,
}: FileRowProps & { onOpen: () => void }) {
  const [open, setOpen] = useDisclosure(sessionId, fileKey(messageId, file.path), false);
  const tag = fileChangeTag(file.status);
  return <li className="min-w-0">
    <button
      type="button"
      aria-expanded={open}
      onClick={() => {
        // 卡片被高度上限截住时，打开某个文件的 diff 看不到内容：一并放开整张卡。
        if (!open) onOpen();
        setOpen(!open);
      }}
      className="hover:bg-muted flex min-h-8 w-full items-center gap-2 px-3 text-left text-2sm"
    >
      <DisclosureChevron open={open} className="size-3" />
      <span className="min-w-0 flex-1 truncate font-mono" title={file.path}>{file.path}</span>
      {/* 「修改」是常态不标，标签为空时整个元素不渲染：留个空节点会被 flex 的 gap 撑出一段空白。 */}
      {tag && <span className="text-muted-foreground">{tag}</span>}
      <DiffStat insertions={file.net.insertions} deletions={file.net.deletions} />
    </button>
    <div hidden={!open}><DeferredDetail visible={open} render={() => <div className="px-3 pb-3 pl-7">
      <FileDiff patch={file.net.patch} path={file.path} />
      {file.operations.length > 1 && <OperationHistory file={file} sessionId={sessionId} messageId={messageId} />}
    </div>} /></div>
  </li>;
}

/** 按文件给这一回合的净变化；改了又改的过程收在每个文件展开后的次级折叠里。 */
export const ChangesCard = memo(function ChangesCard(props: ChangesCardProps) {
  const { card, sessionId, messageId } = props;
  const [expanded, setExpanded] = useDisclosure(sessionId, changesKey(messageId), false);
  const needsClamp = card.files.length > COLLAPSED_ROWS;
  const clamped = needsClamp && !expanded;
  const hidden = card.files.length - COLLAPSED_ROWS;
  return <section data-slot="changes-card" aria-label="文件操作记录" className={cn(SURFACE_CARD_CLASS, "py-2")}>
    <header className="text-muted-foreground flex items-center gap-2 px-3 pb-1 text-2sm">
      <PencilLineIcon className="size-3.5 shrink-0" aria-hidden />文件操作
      <span className="ml-auto" title={TOTALS_TITLE}>
        <DiffStat insertions={card.totals.insertions} deletions={card.totals.deletions} />
      </span>
    </header>
    <div className="relative">
      <ul className={cn("m-0 list-none p-0", clamped && cn(COLLAPSED_LIST_CLASS, "overflow-hidden"))}>
        {card.files.map((file) => <FileHistory key={file.path} file={file} sessionId={sessionId} messageId={messageId} onOpen={() => setExpanded(true)} />)}
      </ul>
      {clamped && <div aria-hidden className="from-surface pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t to-transparent" />}
    </div>
    {needsClamp && (
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => {
          if (expanded) for (const file of card.files) useDisclosureStore.getState().reset(sessionId, fileKey(messageId, file.path));
          setExpanded(!expanded);
        }}
        className="text-muted-foreground hover:bg-muted w-full px-3 py-1 text-left text-2sm"
      >
        {expanded ? "收起" : `展开全部 · 还有 ${hidden} 个文件`}
      </button>
    )}
  </section>;
});
