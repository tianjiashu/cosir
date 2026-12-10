import { useMemo } from "react";

import { ImageStrip } from "@/components/image/image-strip";
import { WebPageIcon } from "@/components/links/link-target-icon";
import { attachmentContentUrl } from "@/lib/assistant/attachments/image-src";
import { callImages, type CallImage } from "@/lib/assistant/tools/call-images";
import { browserActionVerb } from "@/lib/assistant/tools/tool-catalog";
import { tabLabel } from "@/lib/browser/browser-tab-label";
import { useBrowserTab } from "@/lib/browser/host-state-store";
import { useDockActions } from "@/lib/dock/dock-actions-context";
import { resolveLink } from "@/lib/links/resolve-link";
import { objectTargetRef } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";
import { readBrowserPageDisplay, type BrowserActStep, type BrowserPageDisplay } from "@/lib/assistant/tools/browser-page-display";
import { CallOpenButton } from "../call-open-button";
import type { CallView } from "../call-view";
import { DetailSurface } from "./detail-parts";

/**
 * 页面标题（或地址）这段文字登记为网址对象：右键可复制链接、在内置或默认浏览器打开。它在调用行里（行可能整行是展开
 * 按钮），所以只登记、不另做点击。本机网页文件解析成文件对象，空白页、其他协议解析不出时不登记。
 */
function PageLabel({ display }: { display: BrowserPageDisplay; }) {
  const target = resolveLink(display.url, { workspaceRoot: null });
  return <span ref={target ? objectTargetRef({ kind: "link", target }) : undefined} className="truncate">{tabLabel(display.title, display.url)}</span>;
}

/** 地址与标题是调用当时的快照，不是事实源：标签页可能已经导航或关闭（关闭后只标注、不提供打开入口）。 */
function BrowserPageMeta({ display }: { display: BrowserPageDisplay; }) {
  const liveTab = useBrowserTab(display.tabId);
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" title={display.url}>
      <WebPageIcon url={display.url} className="size-3.5" />
      <PageLabel display={display} />
      {liveTab === undefined && <span className="shrink-0">· 标签页已关闭</span>}
    </span>
  );
}

/**
 * 只在网页还开着、且显示在聚焦会话的标签条上时给「打开」：分叉继承来的卡片可能指向来源会话的网页，不能悄悄把
 * 停靠区切到别的会话去。
 */
function OpenTabAction({ display }: { display: BrowserPageDisplay; }) {
  const liveTab = useBrowserTab(display.tabId);
  const dock = useDockActions();
  if (liveTab === undefined || dock === null || liveTab.displaySessionId !== dock.sessionId) return null;
  return <CallOpenButton label={`打开网页：${display.title || display.url}`} onClick={() => dock.revealBrowserTab(display.tabId)} />;
}

/**
 * 截图按对话图片的统一外观显示缩略图，地址按消息附件同一规则解析。截图只在附件库里、没有对应文件（不给 `file`），
 * 右键只有图片那一组动作。
 */
function Screenshot({ assetId, name }: CallImage) {
  const src = attachmentContentUrl(assetId);
  const images = useMemo(() => [{ src, alt: "网页截图", name }], [src, name]);
  return <DetailSurface className="p-2"><ImageStrip images={images} label="网页截图" /></DetailSurface>;
}

/** `browser_act` 的每一步：做完的照常、停下的那步标红带短提示、之后没执行的标灰。目标说明来自网页，只显示。 */
function ActSteps({ steps }: { steps: BrowserActStep[]; }) {
  return (
    <DetailSurface><ol className="flex flex-col gap-0.5" aria-label="动作步骤">
      {steps.map((step, index) => (
        <li key={index} className={cn("flex min-w-0 gap-1.5", step.status === "failed" && "text-destructive", step.status === "skipped" && "text-muted-foreground")}>
          <span className="text-muted-foreground shrink-0 tabular-nums">{index + 1}.</span>
          <span className="shrink-0">{browserActionVerb(step.action)}</span>
          {step.target && <span className="min-w-0 truncate" title={step.target}>{step.target}</span>}
          {step.status === "failed" && step.hint && <span className="shrink-0">· {step.hint}</span>}
          {step.status === "unknown" && <span className="shrink-0 text-warning">· 结果不确定，请先检查页面</span>}
          {step.status === "skipped" && <span className="shrink-0">· 未执行</span>}
        </li>
      ))}
    </ol></DetailSurface>
  );
}

/**
 * `browser-page`（`browser_navigate` / `browser_snapshot` / `browser_act` / `browser_screenshot` 等）：
 * 元信息是页面标题（或地址），截图或动作步骤是展开体（有一步停下时默认展开）。
 */
export const browserPageView: CallView = (data, context) => {
  const display = readBrowserPageDisplay(data);
  if (!display) return null;
  const [screenshot] = callImages(data);
  return {
    meta: context.inherited ? <PageLabel display={display} /> : <BrowserPageMeta display={display} />,
    actions: context.inherited ? null : <OpenTabAction display={display} />,
    detail: screenshot || display.steps?.length ? {
      defaultOpen: display.steps?.some(step => step.status === "failed" || step.status === "unknown") ?? false,
      render: () => screenshot ? <Screenshot {...screenshot} /> : <ActSteps steps={display.steps!} />,
    } : undefined,
  };
};
