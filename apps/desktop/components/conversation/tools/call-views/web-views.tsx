import { resolveLink } from "@/lib/links/resolve-link";
import type { CallView } from "../call-view";
import { readArray, readRecords } from "../display-data-readers";
import { ExternalLinkRow, listDetail } from "./detail-parts";

function siteOf(value: string): string {
  const target = resolveLink(value, { workspaceRoot: null });
  return (target?.kind === "web" && target.reach === "public" && target.host) || value;
}

const withUrl = (value: unknown) => readRecords(value).filter((item) => typeof item.url === "string" && item.url);

const titleOf = (item: Record<string, unknown>) => typeof item.title === "string" && item.title ? item.title : item.url as string;

/**
 * `web-search-results`：只展示标题链接，摘要正文属于模型上下文，不进入卡片。复制给这一页的「标题 + 网址」，
 * 一条一段，贴到别处仍知道每条指向哪里。
 */
export const webSearchView: CallView = (data, context) => {
  return {
    meta: `${readArray(data.results).length} 个结果`,
    detail: listDetail(data, () => withUrl(data.results), "未找到匹配", (item, index) => {
      const rawUrl = item.url as string;
      return <ExternalLinkRow key={`${rawUrl}-${index}`} rawUrl={rawUrl} title={titleOf(item)} />;
    }, {
      label: "复制结果",
      text: (items) => items.map((item) => titleOf(item) === item.url ? String(item.url) : `${titleOf(item)}\n${String(item.url)}`).join("\n\n"),
      logEvent: "web_search_results_copy_failed",
      logData: { toolCallId: context.toolCallId },
    }),
  };
};

/** `web-fetch-urls`：只列出抓取了哪些站点，抓取正文不进入卡片；目标已在行上，这里不再写元信息。复制给网址，一行一个。 */
export const webFetchView: CallView = (data, context) => {
  return {
    detail: listDetail(data, () => withUrl(data.urls), "未找到匹配", (item, index) => {
      const rawUrl = item.url as string;
      return <ExternalLinkRow key={`${rawUrl}-${index}`} rawUrl={rawUrl} title={siteOf(rawUrl)} />;
    }, {
      label: "复制网址",
      text: (items) => items.map((item) => String(item.url)).join("\n"),
      logEvent: "web_fetch_urls_copy_failed",
      logData: { toolCallId: context.toolCallId },
    }),
  };
};
