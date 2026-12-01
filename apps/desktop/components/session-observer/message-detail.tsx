import { useMemo, useRef, useState } from "react";
import { ArrowLeftIcon, CopyIcon, WrapTextIcon } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { ReadonlyTextViewer, type TextViewerHandle } from "@/components/text-viewer/readonly-text-viewer";
import { EditorFindScope } from "@/components/code-editor/editor-find-scope";
import type { ReadingAnchor } from "@/lib/reading/reading-anchor";
import type { ObservedMessage } from "@/lib/api/session-observation";
import {
  contextState,
  formatTime,
  messageTitle,
  relatedMessages,
  toolStatus,
  valueText,
} from "./message-model";

type DetailTab = "reasoning" | "content" | "tools" | "usage" | "json";
const formatTokens = (value: number | null | undefined) =>
  typeof value === "number"
    ? new Intl.NumberFormat("zh-CN").format(value)
    : "未提供";

/** 详情只投影接口字段；页签和滚动是阅读状态，不回写上下文或工具生命周期。 */
export function MessageDetail({
  message,
  messages,
  onLocate,
  onBack,
  narrow,
}: {
  message: ObservedMessage;
  messages: ObservedMessage[];
  onLocate: (sequence: number) => void;
  onBack: () => void;
  narrow: boolean;
}) {
  const [preferredTab, setTab] = useState<DetailTab>("content");
  const [wrap, setWrap] = useState(true);
  const scrollPositions = useRef(new Map<string, ReadingAnchor>());
  const viewer = useRef<TextViewerHandle>(null);

  const related = useMemo(
    () => relatedMessages(message, messages),
    [message, messages],
  );
  const tabs: { value: DetailTab; label: string }[] = [
    { value: "content", label: "内容" },
    ...(message.reasoning_content ? [{ value: "reasoning" as const, label: "思考内容" }] : []),
    ...(related.length || message.tool_calls?.length
      ? [{ value: "tools" as const, label: "关联调用" }]
      : []),
    ...(message.role === "assistant"
      ? [{ value: "usage" as const, label: "用量" }]
      : []),
    { value: "json", label: "JSON" },
  ];
  const tab = tabs.some((item) => item.value === preferredTab)
    ? preferredTab
    : "content";
  const readingKey = `${message.sequence}:${tab}`;
  const text = useMemo(
    () =>
      tab === "reasoning" ? message.reasoning_content ?? "" : tab === "json"
        ? JSON.stringify(message, null, 2)
        : tab === "content"
          ? valueText(message.content)
          : tab === "usage"
            ? valueText(message.usage ?? null)
            : valueText(
                message.tool_call_id
                  ? {
                      tool_call_id: message.tool_call_id,
                      tool_name: message.tool_name ?? null,
                      status: message.status ?? null,
                      content: message.content,
                    }
                  : {
                      tool_calls: message.tool_calls ?? [],
                    },
              ),
    [message, tab],
  );
  const plainText = tab === "reasoning" || (tab === "content" && typeof message.content === "string");
  const usage = message.usage;
  const copy = () => copyText(text, {
    success: tab === "reasoning" ? "已复制思考内容" : tab === "content" ? "已复制内容" : "已复制 JSON",
    logEvent: "context_message_copy_failed",
    logData: { sessionId: message.session_id, sequence: message.sequence, tab },
  });
  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="消息详情">
      <div className="shrink-0 space-y-3 border-b px-5 py-3">
        {narrow && (
          <Button size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon />
            返回列表
          </Button>
        )}
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-sm font-semibold">
            <span className="mr-2 font-mono">#{message.sequence}</span>
            {messageTitle(message)}
            <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">{message.role}</span>
          </h2>
        </div>
        {/* 元信息只放标题说不清的：角色跟在标题后，常态（正常完成、在对话里显示）不单列。 */}
        <dl className="grid grid-cols-[auto_minmax(0,1fr)_auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 break-all text-xs">
          <dt className="text-muted-foreground">回合</dt>
          <dd>
            {message.sequence === 0
              ? "会话系统提示词"
              : `${message.inherited ? "继承 · " : ""}回合 ${message.turn}`}
          </dd>
          <dt className="text-muted-foreground">模型上下文</dt>
          <dd>{contextState(message).label}</dd>
          {!message.project_to_transport && (
            <>
              <dt className="text-muted-foreground">对话界面</dt>
              <dd>不显示</dd>
            </>
          )}
          <dt className="text-muted-foreground">创建时间</dt>
          <dd>{formatTime(message.created_at, true)}</dd>
          <dt className="text-muted-foreground">更新时间</dt>
          <dd>{formatTime(message.updated_at, true)}</dd>
          {message.tool_call_id && (
            <>
              <dt className="text-muted-foreground">调用 ID</dt>
              <dd className="font-mono">{message.tool_call_id}</dd>
            </>
          )}
          {message.role === "tool" && message.status !== "completed" && (
            <>
              <dt className="text-muted-foreground">工具状态</dt>
              <dd className={message.status === "failed" ? "text-destructive" : undefined}>
                {toolStatus(message.status)}
              </dd>
            </>
          )}
        </dl>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedControl
            size="sm"
            aria-label="消息详情视图"
            value={tab}
            options={tabs}
            onValueChange={setTab}
          />
          <div className="flex gap-1">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="自动换行"
              aria-pressed={wrap}
              onClick={() => setWrap((value) => !value)}
            >
              <WrapTextIcon />
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void copy()}>
              <CopyIcon />
              {tab === "reasoning" ? "复制思考内容" : tab === "content" ? "复制内容" : "复制 JSON"}
            </Button>
          </div>
        </div>
      </div>
      {tab === "tools" && (
        <div className="max-h-44 shrink-0 space-y-2 overflow-auto border-b px-5 py-3 text-xs">
          {!message.tool_calls?.length ? (
            <>
              <p className="text-muted-foreground">发起这次调用的模型回复，以及同一调用的其他记录</p>
              {related.length ? (
                related.map((item) => (
                  <Button
                    key={item.sequence}
                    size="sm"
                    variant="link"
                    onClick={() => onLocate(item.sequence)}
                  >
                    {item.role === "assistant" ? "查看调用" : "查看记录"} #{item.sequence}
                  </Button>
                ))
              ) : (
                <p>当前查询范围没有对应调用记录。</p>
              )}
            </>
          ) : (
            <>
              {message.tool_calls?.map((call, index) => {
                const results = related.filter(
                  (item) => item.tool_call_id === call.id,
                );
                return (
                  <div
                    key={index}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <span className="font-mono">
                      {typeof call.name === "string" ? call.name : "未命名工具"}
                    </span>
                    {results.length ? (
                      results.map((item) => (
                        <Button
                          key={item.sequence}
                          size="sm"
                          variant="link"
                          onClick={() => onLocate(item.sequence)}
                        >
                          查看结果 #{item.sequence}
                        </Button>
                      ))
                    ) : (
                      <span className="text-muted-foreground">
                        当前查询范围没有对应结果
                      </span>
                    )}
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}
      {tab === "usage" && (
        <div className="shrink-0 border-b px-5 py-3 text-xs">
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {([
              ["输入 tokens", usage?.input_tokens],
              ["输出 tokens", usage?.output_tokens],
              ["总计 tokens", usage?.total_tokens],
              ["缓存命中 tokens", usage?.cache_hit_tokens],
              ["缓存写入 tokens", usage?.cache_write_tokens],
              ["推理 tokens", usage?.reasoning_tokens],
            ] as const).map(([label, value]) => (
              <div key={label}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="mt-1 font-mono">{formatTokens(value)}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}
      <EditorFindScope
        target={{
          find: (term, direction) => viewer.current?.find(term, direction) ?? null,
          refresh: (term) => viewer.current?.refresh(term) ?? null,
        }}
        contentKey={readingKey}
        label="在消息中查找"
        className="min-h-0 flex-1"
      >
        <div className="h-full" data-testid="observer-detail-content">
          <ReadonlyTextViewer
            ref={viewer}
            key={readingKey}
            text={text}
            name={plainText ? "message.txt" : "message.json"}
            ariaLabel={`${tabs.find((item) => item.value === tab)!.label} · 消息 #${message.sequence}`}
            wrap={wrap}
            anchor={scrollPositions.current.get(readingKey)}
            onAnchorChange={(anchor) => {
              scrollPositions.current.set(readingKey, anchor);
            }}
          />
        </div>
      </EditorFindScope>
    </section>
  );
}
