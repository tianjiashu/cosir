import type { ReactNode } from "react";
import { CheckIcon, MoreHorizontalIcon } from "lucide-react";
import { DropdownMenu } from "radix-ui";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { MENU_SEPARATOR_CLASS, ObjectMenuItems } from "@/components/object-actions/object-menu-items";
import { useObjectActions } from "@/components/object-actions/use-object-actions";
import { Button } from "@/components/ui/button";
import { MENU_CONTENT_CLASS, MENU_ITEM_CLASS } from "@/components/ui/menu-tokens";
import type { FileInfo } from "@/lib/api/workspace-files";
import type { FileSource } from "@/lib/files/file-scope";
import { formatByteSize } from "@/lib/format/byte-size";
import { formatRelativeTime } from "@/lib/format/relative-time";
import { ObjectActions } from "@/lib/object-actions/object-actions";
import type { ObjectTarget } from "@/lib/object-actions/object-targets";
import { cn } from "@/lib/utils";

/**
 * 文件浏览器的第一行：目录栏的文件名搜索与阅读栏的工具栏共用同一行高，左右两栏因此对齐。
 * 不画分割线，靠留白分隔。
 */
export const READING_ROW_CLASS = "flex h-11 shrink-0 items-center gap-1 px-2";

/**
 * 预览器从外层拿到的东西：看的是哪个文件（`source`），以及外层给的控件——路径行（工作区是目录开关加可点的路径，
 * 本机文件是完整路径）与读不到文件时能做的事。预览器只把它们放到位，不关心文件来自工作区还是本机。
 */
export type ReadingNavigation = {
  source: FileSource;
  pathBar: ReactNode;
  /** 关掉这个文件（「文件不存在」时给用户的出口）。 */
  close: () => void;
  /** 在所在浏览器里按文件名查找（「文件不存在」时的另一个出口）。 */
  searchByName: (name: string) => void;
};

/** 「更多」里的菜单项外观：与对象菜单同一套（`MENU_ITEM_CLASS`），开关的勾与快捷键靠右。 */
const READING_ITEM_CLASS = cn(MENU_ITEM_CLASS, "flex items-center gap-2");

/**
 * 阅读器共用的唯一一条操作栏：左边是外层给的路径行（`navigation.pathBar`），右侧依次是视图切换、
 * 预览器自身的操作与「更多」菜单。各预览器（文本、图片、PDF）自己渲染它并只往槽位里放自身控件，不再另起一行工具栏。
 *
 * 「更多」是一个下拉菜单，从上到下三组，各组为空就不出现：
 * - 怎么看（`options`，用 `ReadingMenuItem`）；
 * - 这个文件能做的事：对象动作（`ObjectActions`：添加到对话、复制 ▸、另存为、打开方式 ▸、在 X 中显示），与目录树右键、
 *   路径行文件名菜单同一份，不在这里另写出口。`object` 缺省是文件本身；图片预览传图片对象（复制图片、另存为、作为图片
 *   添加，再接文件那一组）。身在文件浏览器里，文件本身不给「在文件浏览器中打开」；
 * - 文件信息：大小与修改时间，`details` 接在后面（图片尺寸这类关于文件本身的事实）。文本编码不在这里：由后端识别，用户不用知道也不能改。
 *
 * 用菜单（而不是弹层里放按钮）是为了让对象动作的子菜单（复制 ▸、打开方式 ▸）与右键菜单同一个部件渲染
 * （`ObjectMenuItems` 只接 Radix 菜单部件）。快捷键不写成说明文字，有快捷键的操作在菜单项右侧或按钮提示里经登记表展示。
 */
export function ReadingToolbar({ navigation, info, view, actions, options, details, object }: {
  navigation: ReadingNavigation;
  info?: FileInfo;
  view?: ReactNode;
  actions?: ReactNode;
  options?: ReactNode;
  details?: ReactNode;
  /** 「更多」里对象动作的对象；缺省是 `navigation.source` 这个文件本身。 */
  object?: ObjectTarget;
}) {
  return (
    <div className={READING_ROW_CLASS} aria-label="文件阅读工具栏">
      <div className="flex min-w-0 flex-1 items-center gap-1">{navigation.pathBar}</div>
      <div className="flex shrink-0 items-center gap-0.5 text-xs">{view}{actions}</div>
      {info && (
        <DropdownMenu.Root modal={false}>
          <DropdownMenu.Trigger asChild>
            <Button size="icon-sm" variant="ghost" aria-label="更多阅读选项" title="更多阅读选项">
              <MoreHorizontalIcon />
            </Button>
          </DropdownMenu.Trigger>
          <DropdownMenu.Portal>
            <DropdownMenu.Content
              align="end"
              sideOffset={4}
              aria-label="更多阅读选项"
              className={cn(MENU_CONTENT_CLASS, "w-64")}
              // 动作把焦点交给了别处（跳转到行的输入框、对话输入框）时不抢回触发按钮；其余照常还给触发按钮。
              onCloseAutoFocus={(event) => {
                const focused = document.activeElement;
                if (focused instanceof HTMLElement && focused !== document.body && !focused.closest("[data-radix-menu-content]"))
                  event.preventDefault();
              }}
            >
              {options && <>{options}<DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} /></>}
              {object ? <ObjectItems object={object} /> : <FileItems source={navigation.source} />}
              <DropdownMenu.Separator className={MENU_SEPARATOR_CLASS} />
              <FileFacts info={info}>{details}</FileFacts>
            </DropdownMenu.Content>
          </DropdownMenu.Portal>
        </DropdownMenu.Root>
      )}
    </div>
  );
}

/** 文件本身的对象动作。菜单内容打开时才挂载，订阅对话通道不让工具栏随之重渲染。 */
function FileItems({ source }: { source: FileSource }) {
  const conversation = useAddToConversation();
  const actions = ObjectActions.forFileEntry(source.scope, { path: source.path, directory: false }, { conversation, source: "reading_toolbar" });
  return <ObjectMenuItems actions={actions} parts={DropdownMenu} />;
}

/** 调用方给的对象（图片预览的这张图，就是当前文件）：链接与文件定位按文档里的打开器（与内容区右键同一个）。 */
function ObjectItems({ object }: { object: ObjectTarget }) {
  const actions = useObjectActions(object, { linkSource: "document", source: "reading_toolbar", currentFile: true });
  return <ObjectMenuItems actions={actions} parts={DropdownMenu} />;
}

/**
 * 「更多」里「怎么看」的一项。`checked` 给出时是开关（勾在右侧，文字与其他项左对齐），`shortcut` 是右侧的按键提示，
 * 文字只经 `shortcutLabel` / `formatKeys` 生成。动作项点完菜单收起；开关与 `keepOpen`（连续点的，如缩放）留着，
 * 方便看效果或再点。只能放在 `ReadingToolbar` 的「更多」里（Radix 菜单项离开菜单会直接报错）。
 */
export function ReadingMenuItem({ checked, shortcut, keepOpen = false, onClick, children }: {
  checked?: boolean;
  shortcut?: string;
  keepOpen?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  const label = (
    <>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {shortcut && <span className="text-muted-foreground text-xs">{shortcut}</span>}
    </>
  );
  if (checked !== undefined)
    return (
      <DropdownMenu.CheckboxItem checked={checked} className={READING_ITEM_CLASS}
        onSelect={(event) => {
          event.preventDefault();
          onClick();
        }}>
        {label}
        <DropdownMenu.ItemIndicator><CheckIcon aria-hidden="true" className="size-3.5" /></DropdownMenu.ItemIndicator>
      </DropdownMenu.CheckboxItem>
    );
  return (
    <DropdownMenu.Item className={READING_ITEM_CLASS}
      onSelect={(event) => {
        if (keepOpen) event.preventDefault();
        onClick();
      }}>
      {label}
    </DropdownMenu.Item>
  );
}

/**
 * 关于文件本身的事实：大小、修改时间，加上阅读器给的（图片尺寸）。悬停看精确字节数与时间。只读文字不是菜单项，
 * 键盘导航跳过它。
 */
function FileFacts({ info, children }: { info: FileInfo; children?: ReactNode }) {
  const modified = new Date(info.modified_ns / 1_000_000);
  return (
    <div className="text-muted-foreground flex flex-col text-xs [&>p]:px-2 [&>p]:py-1">
      <p title={`${info.size.toLocaleString()} 字节 · ${modified.toLocaleString()}`}>
        {formatByteSize(info.size)} · 修改于 {formatRelativeTime(modified)}
      </p>
      {children}
    </div>
  );
}
