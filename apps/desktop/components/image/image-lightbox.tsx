import { useEffect, useRef, useState, type ReactNode } from "react";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { ChevronLeftIcon, ChevronRightIcon, CopyIcon, DownloadIcon, ImageIcon, ImageOffIcon, MessageSquarePlusIcon, XIcon, type LucideIcon } from "lucide-react";

import type { LinkSource } from "@/components/links/use-open-link";
import { ObjectContextMenu } from "@/components/object-actions/object-context-menu";
import { ObjectMoreButton } from "@/components/object-actions/object-more-button";
import { useObjectActions } from "@/components/object-actions/use-object-actions";
import { useObjectDrag } from "@/components/object-actions/use-object-drag";
import { TooltipIconButton } from "@/components/ui/tooltip-icon-button";
import { ObjectAction } from "@/lib/object-actions/object-action";
import { objectTargetRef, type ImageObjectTarget } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";

/**
 * 灯箱里的一张图；`src` 解析不到（附件定位失效）时显示「图片无法显示」，不影响翻页。
 * `object` 是这张图作为对象是什么（原图、文件名、对应的文件），由调用方给出——缩略图右键用的就是同一个，灯箱不从 DOM
 * 或地址反推；不给时灯箱只能看，没有工具栏动作与右键菜单（输入框里的待发图片）。
 */
export type LightboxImage = { src: string | undefined; alt: string; object?: ImageObjectTarget | null };

type ImageLightboxProps = {
  images: readonly LightboxImage[];
  /** 当前显示第几张；null 或越界即关闭。 */
  index: number | null;
  onIndexChange: (index: number | null) => void;
  /** 对象动作里打开链接用的打开器所在界面（文件那一组的「在文件浏览器中打开」），与缩略图所在界面一致；只进日志。 */
  linkSource?: LinkSource;
};

/** 日志里的来源界面（对象动作、右键菜单）。 */
const LIGHTBOX_SOURCE = "image_lightbox";

/**
 * 图片放大预览：一组图片共用一个全屏暗色灯箱，多张时可以左右翻看。
 *
 * 打开哪一张由图片组（`useImageGallery`）持有，缩略图只负责请求打开；灯箱本身不知道图片从哪来。
 * 焦点锁定、Esc 关闭、焦点归还、背景不可交互与滚动锁定都交给 base-ui Dialog，不在这里手写；
 * 点遮罩或点图片都关闭（看图灯箱的常见习惯），两者都是普通点击、不可聚焦。翻页到头不循环，相邻两张预先加载，翻页时不闪。
 *
 * 当前图有对象时，右上角工具栏给「复制图片 · 另存为 · 添加到对话」，对应着文件时再加「⋯」放完整的对象菜单；图片上右键弹
 * 同一份对象菜单（`ObjectContextMenu` 包住弹层根元素）。动作只来自 `ObjectActions`，这里不写动作本身。
 * 菜单（Radix）渲染在弹层之外的 portal 里、盖在弹层上：点菜单项不算点弹层外（base-ui 只认点到它自己的遮罩），Esc 先关菜单，
 * 灯箱留着（右键菜单由 `ObjectContextMenu` 统一止住 Esc；`tests/e2e/image-object-actions.spec.ts`、
 * `adversarial-surfaces-stories.spec.ts` 守着）。
 */
export function ImageLightbox({ images, index, onIndexChange, linkSource = "message" }: ImageLightboxProps) {
  const current = index === null ? undefined : images[index];
  const count = images.length;
  const closeRef = useRef<HTMLButtonElement>(null);
  const go = (step: -1 | 1) => {
    if (index === null) return;
    const next = index + step;
    if (next >= 0 && next < count) onIndexChange(next);
  };
  useArrowKeys(current !== undefined, go);
  usePreloadNeighbors(images, index);

  return (
    <DialogPrimitive.Root open={current !== undefined} onOpenChange={(open) => { if (!open) onIndexChange(null); }}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="fixed inset-0 z-overlay bg-black/80 duration-200 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0" />
        <ObjectContextMenu linkSource={linkSource} surface={LIGHTBOX_SOURCE}>
          <DialogPrimitive.Popup
            // 打开时焦点落在关闭按钮上，不落在工具栏第一个动作上（聚焦会弹出它的提示）。
            initialFocus={closeRef}
            className="fixed inset-0 z-overlay flex items-center justify-center p-8 outline-none duration-200 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95"
          >
            <DialogPrimitive.Title className="sr-only">放大的图片</DialogPrimitive.Title>
            {/* Popup 铺满视口，点图片以外的空白处等同点遮罩。普通点击层而非 Close：不可聚焦，打开时焦点落在关闭按钮上。 */}
            <div className="absolute inset-0 cursor-zoom-out" aria-hidden="true" onClick={() => onIndexChange(null)} />
            {current && <LightboxPicture key={`${index}:${current.src}`} image={current} onClose={() => onIndexChange(null)} />}
            {/* 实底悬浮条（与菜单同一档底板）：半透明时应用页头的图标会透到按钮后面，深色下又融进遮罩，看不清是一排按钮。 */}
            <div data-slot="lightbox-toolbar" className="bg-popover text-muted-foreground shadow-floating absolute end-4 top-4 flex items-center gap-1 rounded-lg p-1">
              {current?.object && <LightboxActions object={current.object} linkSource={linkSource} />}
              <DialogPrimitive.Close
                ref={closeRef}
                aria-label="关闭放大图片"
                className="hover:bg-muted hover:text-foreground focus-visible:ring-ring grid size-8 cursor-pointer place-items-center rounded-md outline-none focus-visible:ring-2"
              >
                <XIcon className="size-5" />
              </DialogPrimitive.Close>
            </div>
            {count > 1 && index !== null && (
              <div className="bg-background/80 text-foreground absolute bottom-6 left-1/2 flex -translate-x-1/2 items-center gap-3 rounded-lg p-1 text-sm">
                <LightboxStep label="上一张" disabled={index === 0} onClick={() => go(-1)}>
                  <ChevronLeftIcon className="size-5" />
                </LightboxStep>
                <span aria-live="polite" className="min-w-14 text-center tabular-nums">{index + 1} / {count}</span>
                <LightboxStep label="下一张" disabled={index === count - 1} onClick={() => go(1)}>
                  <ChevronRightIcon className="size-5" />
                </LightboxStep>
              </div>
            )}
          </DialogPrimitive.Popup>
        </ObjectContextMenu>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/**
 * 工具栏上常用的几项，按 `ObjectActions` 的动作 id 取（文案、可用与否、置灰原因都来自它）；当前环境没有的动作（没有桌面
 * 宿主时的另存为）不出按钮。其余动作（文件那一组）在「⋯」里，只在图片对应着文件时出现：没有文件时菜单与工具栏重复。
 */
const TOOLBAR_ACTIONS: readonly { id: string; icon: LucideIcon }[] = [
  { id: "copy-image", icon: CopyIcon },
  { id: "save-as", icon: DownloadIcon },
  { id: "add-image-to-conversation", icon: MessageSquarePlusIcon },
];

/**
 * 当前图的动作按钮。只在灯箱开着时挂载，缩略图列表不各订阅一份打开器与对话通道。不能添加到对话时按钮仍在、变淡，
 * 提示写出原因（用 `aria-disabled` 而不是 `disabled`：禁用的按钮收不到悬停，原因就看不到了）。
 */
function LightboxActions({ object, linkSource }: { object: ImageObjectTarget; linkSource: LinkSource }) {
  const actions = useObjectActions(object, { linkSource, source: LIGHTBOX_SOURCE });
  const byId = new Map(actions.groups.flat().flatMap((entry) => (entry instanceof ObjectAction ? [[entry.id, entry] as const] : [])));
  return (
    <>
      {TOOLBAR_ACTIONS.map(({ id, icon: Icon }) => {
        const action = byId.get(id);
        if (!action) return null;
        return (
          <TooltipIconButton
            key={id}
            tooltip={action.hint ? `${action.label}：${action.hint}` : action.label}
            aria-disabled={action.disabled || undefined}
            onClick={() => { if (!action.disabled) action.run(); }}
            className="hover:text-foreground size-8 p-1.5 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:bg-transparent"
          >
            <Icon className="size-4" />
          </TooltipIconButton>
        );
      })}
      {object.file && <ObjectMoreButton target={object} name={object.name} linkSource={linkSource} source={LIGHTBOX_SOURCE} className="size-8" />}
    </>
  );
}

function LightboxStep({ label, disabled, onClick, children }: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="hover:bg-muted cursor-pointer rounded-md p-1.5 disabled:cursor-default disabled:opacity-40 disabled:hover:bg-transparent"
    >
      {children}
    </button>
  );
}

/**
 * 在 document 上听左右键，只在打开时翻页。焦点要等打开动画后才移进弹窗，挂在弹窗上的处理会漏掉
 * 刚打开就按下的键；监听随组件挂载一次注册（图片组一直挂着灯箱），不随开关挂卸，免得在
 * 「已经显示、effect 还没跑」的间隙里丢键。开关与回调每次渲染经 ref 取最新值。
 */
function useArrowKeys(active: boolean, go: (step: -1 | 1) => void) {
  const latest = useRef({ active, go });
  latest.current = { active, go };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!latest.current.active) return;
      if (event.key === "ArrowLeft") latest.current.go(-1);
      else if (event.key === "ArrowRight") latest.current.go(1);
    };
    // 捕获阶段：焦点所在的控件（如 base-ui 按钮）处理按键时可能阻止冒泡。
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);
}

/** 预先加载当前图片前后各一张：浏览器缓存命中后，翻页时新图立即可显示。 */
function usePreloadNeighbors(images: readonly LightboxImage[], index: number | null) {
  useEffect(() => {
    if (index === null) return;
    for (const neighbor of [images[index - 1], images[index + 1]]) {
      if (neighbor?.src) new window.Image().src = neighbor.src;
    }
  }, [images, index]);
}

/** 高宽比超过它的图（整页截图等）按宽度铺满、上下滚动；完整缩进一屏只剩一条细线，看不清。 */
const TALL_IMAGE_RATIO = 2.5;

/**
 * 点图片也关闭；用普通点击而不是渲染成 Close 按钮，图片在无障碍树里仍是图片。
 *
 * 普通图片整张完整显示；长图加载后改为在可滚动的容器里按宽度铺满（不超过原始宽度，不放大），
 * 打开时停在顶部。是否为长图要等加载出原始尺寸才知道，加载期间按普通图片处理。
 *
 * 有对象时图片元素登记为右键目标（`objectTargetRef`），右键图片弹这张图的对象菜单、对应着文件时可拖出；空白处右键不弹。
 */
function LightboxPicture({ image, onClose }: { image: LightboxImage; onClose: () => void }) {
  const [state, setState] = useState<"loading" | "loaded" | "error">(image.src ? "loading" : "error");
  const [tallWidth, setTallWidth] = useState<number | null>(null);
  const drag = useObjectDrag(image.object ?? null);
  if (state === "error") {
    return (
      <div className="text-background/80 relative flex flex-col items-center gap-2 text-sm" role="alert">
        <ImageOffIcon className="size-8" aria-hidden="true" />
        图片无法显示
      </div>
    );
  }
  const picture = (
    <img
      ref={image.object ? objectTargetRef(image.object) : undefined}
      {...drag}
      src={image.src}
      alt={image.alt}
      className={cn(
        "relative cursor-zoom-out",
        tallWidth === null ? "max-h-[90vh] max-w-[90vw] object-contain" : "block h-auto w-full",
        state === "loading" && "invisible",
      )}
      onClick={onClose}
      onLoad={(event) => {
        const { naturalWidth, naturalHeight } = event.currentTarget;
        if (naturalWidth > 0 && naturalHeight / naturalWidth > TALL_IMAGE_RATIO) setTallWidth(naturalWidth);
        setState("loaded");
      }}
      onError={() => setState("error")}
    />
  );
  return (
    <>
      {state === "loading" && <ImageIcon className="text-background/60 absolute size-8 animate-pulse" aria-hidden="true" />}
      {tallWidth === null ? picture : (
        <div
          data-slot="lightbox-scroll"
          tabIndex={0}
          aria-label="长图，可上下滚动"
          className="relative max-h-[90vh] w-[90vw] overflow-y-auto overscroll-contain rounded-sm outline-none"
          style={{ maxWidth: tallWidth }}
        >
          {picture}
        </div>
      )}
    </>
  );
}
