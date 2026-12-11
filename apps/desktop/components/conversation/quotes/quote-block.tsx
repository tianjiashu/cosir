import { useState } from "react";

import { StaticMarkdown } from "@/components/markdown/static-markdown";
import { ClampedContent } from "@/components/ui/clamped-content";
import type { QuoteCapsule } from "@/lib/assistant/capsules";

import { QuoteSourceTag } from "./quote-source-tag";

/** 收起后留三行正文（`--prose-line-height` 为 26px）。 */
const QUOTE_CLAMP_HEIGHT = 3 * 26;

/**
 * 已发送消息里的一段摘录：出处（`QuoteSourceTag`，文件与网页可点回原处）、左竖线引文（长的收起，可显示全部），批注紧跟其下；
 * 原文与批注读起来是一组。
 */
export function QuoteBlock({ capsule }: { capsule: QuoteCapsule }) {
  const [open, setOpen] = useState(false);
  return (
    <div data-quote-block="true" className="mb-2 flex min-w-0 flex-col gap-1">
      <QuoteSourceTag capsule={capsule} className="text-muted-foreground w-fit text-xs" />
      <div className="text-muted-foreground min-w-0 border-l-2 pl-3">
        <ClampedContent limit={QUOTE_CLAMP_HEIGHT} open={open} onOpenChange={setOpen}><StaticMarkdown>{capsule.text}</StaticMarkdown></ClampedContent>
      </div>
      {capsule.note && <div className="whitespace-pre-wrap">{capsule.note}</div>}
    </div>
  );
}
