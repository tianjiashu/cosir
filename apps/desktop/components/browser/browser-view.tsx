import { ArrowLeftIcon, ArrowRightIcon, CopyIcon, RotateCwIcon } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";

import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { EmptyState } from "@/components/ui/state-panel";
import type { BrowserNavigation, CosirHost } from "@/electron/shared/host-contract";
import { watchOverlays } from "@/lib/browser/overlay-watch";
import { displayedAddress } from "@/lib/browser/browser-tab-label";
import { copyText } from "@/lib/clipboard";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";

/**
 * 一个标签页的实时画面：工具行（后退、前进、刷新、地址栏）+ 一块占位区域，网页由宿主作为原生画面放在占位区域上。
 *
 * 占位区域只上报「想放在哪」，摆放事实在宿主（同一时刻只挂一个标签）。原生画面叠在整个页面之上、不受 CSS 隐藏
 * 控制，所以可见性必须显式交进来（`visible`，由停靠区推导）：不可见（切到别的标签、收起面板、离开对话页、打开
 * 选择页）或卸载时摘下画面，并停掉尺寸、窗口与弹层的观察，页面在后台继续工作，Agent 不受影响；重新可见时再摆上。
 * 宿主保证乱序到达的旧 `place(null)` 不会误摘新视图。弹层盖到占位区域时先放冻结帧再收起画面，弹层消失后恢复
 * 实时画面（设计稿 §6.1）。空白页一显示就把焦点放进地址栏：新开网页后直接输入地址。
 *
 * 视口归宿主（`TabEmulation`）：默认跟随占位区域的大小，网页按真实大小铺满；面板尺寸停稳之前，或 Agent 固定了
 * 视口时，宿主把视口画面等比缩放、水平居中、顶部对齐放进占位矩形，宽高比不同时留白露出这里的底色。冻结帧是
 * 视口的截图，所以 `<img>` 用 `object-contain object-top`——与宿主同一摆放规则，换上冻结帧时画面不跳；宿主的
 * 摆放规则变了，这里要一起改。
 *
 * 工具行在地址栏旁给「复制网址」，空白页没有网址，也就没有它。
 */
export function BrowserView({ host, tabId, url, loading, crashed, visible, children }: {
  host: CosirHost;
  tabId: string;
  url: string;
  loading: boolean;
  crashed: boolean;
  visible: boolean;
  /** 工具行与画面之间的提示条（弹窗、Agent 操作），在原生画面占位区之外，不会被网页盖住。 */
  children?: ReactNode;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const addressInput = useRef<HTMLInputElement>(null);
  const blank = displayedAddress(url) === "";
  const [frozen, setFrozen] = useState<string | null>(null);
  const [address, setAddress] = useState(url);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    if (!editing) setAddress(displayedAddress(url));
  }, [url, editing]);

  useEffect(() => {
    if (visible && blank) addressInput.current?.focus();
  }, [visible, blank]);

  useEffect(() => {
    // 不可见时冻结帧也没用了：重新可见时按当下有没有弹层重新判断。
    if (!visible) {
      setFrozen(null);
      return;
    }
    // 崩溃的页面不放上来：原生画面会盖住下面的「页面已崩溃」提示。
    if (crashed) return;
    const element = slot.current!;
    let covered = false;
    let disposed = false;
    // 每次遮挡状态变化递增；冻结帧是异步取的，回来时状态已变就丢弃。
    let generation = 0;
    const place = (shown: boolean) => {
      const rect = element.getBoundingClientRect();
      const placement = shown ? { x: rect.left, y: rect.top, width: rect.width, height: rect.height } : null;
      host.browser.place(tabId, placement).catch((error: unknown) => {
        void frontendLog("WARNING", "browser_place_failed", "内置浏览器画面摆放失败", { data: { tabId }, error });
      });
    };
    const report = () => {
      if (!covered && !disposed) place(true);
    };
    const resizeObserver = new ResizeObserver(report);
    resizeObserver.observe(element);
    // 停靠区贴在窗口右侧：窗口变宽变窄时位置会变而尺寸不变，ResizeObserver 收不到。
    window.addEventListener("resize", report);
    const stopWatching = watchOverlays(element, (isCovered) => {
      covered = isCovered;
      const current = ++generation;
      if (!isCovered) {
        setFrozen(null);
        report();
        return;
      }
      host.browser.freeze(tabId).then(
        (image) => {
          if (disposed || current !== generation) return;
          setFrozen(image);
          // 先让冻结帧画出来，再收起原生画面，中间不闪白。
          requestAnimationFrame(() => {
            if (!disposed && current === generation) place(false);
          });
        },
        () => {
          if (!disposed && current === generation) place(false);
        },
      );
    });
    report();
    return () => {
      disposed = true;
      resizeObserver.disconnect();
      window.removeEventListener("resize", report);
      stopWatching();
      place(false);
    };
  }, [host, tabId, crashed, visible]);

  const navigate = (navigation: BrowserNavigation) => {
    host.browser.navigate(tabId, navigation).catch((error: unknown) => {
      notify.error("页面打开失败", { error, fallback: "请检查地址后重试" });
    });
  };
  const copyAddress = () => {
    void copyText(url, { success: "已复制网址", logEvent: "browser_url_copy_failed", logData: { tabId } });
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const target = address.trim();
    if (!target) return;
    setEditing(false);
    navigate({ url: target });
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <form className="flex h-10 shrink-0 items-center gap-1 border-b px-2" onSubmit={submit}>
        <TooltipIconButton tooltip="后退" type="button" className="size-7" onClick={() => navigate({ action: "back" })}>
          <ArrowLeftIcon />
        </TooltipIconButton>
        <TooltipIconButton tooltip="前进" type="button" className="size-7" onClick={() => navigate({ action: "forward" })}>
          <ArrowRightIcon />
        </TooltipIconButton>
        <TooltipIconButton tooltip="刷新" type="button" className="size-7" onClick={() => navigate({ action: "reload" })}>
          {loading ? <Spinner className="size-3.5" /> : <RotateCwIcon />}
        </TooltipIconButton>
        <Input
          ref={addressInput}
          aria-label="网址"
          placeholder="输入网址"
          className="bg-muted dark:bg-muted h-8 flex-1 border-transparent text-xs"
          value={address}
          spellCheck={false}
          onFocus={() => setEditing(true)}
          onBlur={() => setEditing(false)}
          onChange={(event) => setAddress(event.target.value)}
        />
        {/* 按下时不抢焦点：地址栏正在编辑的内容不因此失焦、换回当前网址。 */}
        {!blank && (
          <TooltipIconButton tooltip="复制网址" type="button" className="size-7 shrink-0" onMouseDown={(event) => event.preventDefault()} onClick={copyAddress}>
            <CopyIcon />
          </TooltipIconButton>
        )}
      </form>
      {children}
      <div ref={slot} className="bg-muted/30 relative min-h-0 flex-1" data-browser-slot={tabId}>
        {frozen && <img src={frozen} alt="" className="absolute inset-0 size-full object-contain object-top" />}
        {crashed && (
          <div className="absolute inset-0 flex items-center justify-center">
            <EmptyState
              title="页面已崩溃"
              action={<Button type="button" variant="outline" size="sm" onClick={() => navigate({ action: "reload" })}>刷新</Button>}
            />
          </div>
        )}
      </div>
    </div>
  );
}
