import { useMemo } from "react";
import { MessagePrimitive, useAuiState, type ThreadUserMessage } from "@assistant-ui/react";

import { FileChip, SkillChip, type ChipMenu } from "@/components/composer/token-chips";
import { MarkdownText } from "@/components/markdown/markdown-text";
import { StaticMarkdown } from "@/components/markdown/static-markdown";
import { ReferenceChip } from "@/components/workspace-references/reference-chip";
import { QuoteBlock } from "@/components/conversation/quotes/quote-block";
import { userMessageSegments } from "@/lib/assistant/turn/user-message-segments";
import { markdownDocumentExcerpt } from "@/lib/text-selection/excerpt-blocks";

/**
 * 用户消息气泡内的正文与行内胶囊（图片除外，见 `UserMessageImages`）。
 *
 * 文件、引用、Skill、摘录是正文里的胶囊标签，由 `userMessageSegments` 一处解析成与输入框同款的胶囊，
 * 发送前后外观一致；摘录是块级引文（原文 + 批注），排在正文前。没有胶囊时整段走 `MarkdownText`，保留完整 Markdown 排版；有胶囊时按片段渲染，
 * 段落改为行内以便胶囊与文字同行（与输入框里的排版一致）。
 *
 * 文件、引用与 Skill 胶囊是对象（可打开、可拖出、有文件菜单）。`chipMenu` 说胶囊的右键菜单归谁（见 `ChipMenu`）：
 * 消息气泡外面包着消息右键菜单，传 `surface`；排队条没有，用缺省的 `own`。
 */
export function UserMessageContent({ chipMenu = "own" }: { chipMenu?: ChipMenu }) {
  // 本组件只挂在用户消息下，parts 恒为用户消息的内容形状。
  const parts = useAuiState((state) => state.message.parts) as ThreadUserMessage["content"];
  const segments = useMemo(() => userMessageSegments(parts), [parts]);

  if (segments.every((segment) => segment.type === "text")) {
    return (
      <MessagePrimitive.Parts>{({ part }) => (
        part.type === "text" ? <MarkdownText /> : null
      )}</MessagePrimitive.Parts>
    );
  }
  return (
    <div>
      {segments.map((segment, index) => {
        switch (segment.type) {
          case "text":
            // 文字片段是可摘录的整篇 Markdown（见 `excerpt-blocks`）；胶囊与摘录块不登记，不进摘录。
            return (
              <div key={index} {...markdownDocumentExcerpt(segment.text)} className="contents">
                <StaticMarkdown className="contents [&>p]:inline">
                  {segment.text}
                </StaticMarkdown>
              </div>
            );
          case "ref":
            return <ReferenceChip key={index} capsule={segment.capsule} menu={chipMenu} />;
          case "skill":
            return <SkillChip key={index} name={segment.capsule.name} path={segment.capsule.path} menu={chipMenu} />;
          case "file":
            return <FileChip key={index} path={segment.capsule.path} menu={chipMenu} />;
          case "quote":
            return <QuoteBlock key={index} capsule={segment.capsule} />;
        }
      })}
    </div>
  );
}

/** 气泡里是否有可渲染内容（非空白正文）；只有图片的消息不画空气泡。 */
export function useHasUserMessageContent(): boolean {
  return useAuiState((state) => state.message.parts.some(
    (part) => part.type === "text" && part.text.trim().length > 0,
  ));
}
