import {
  AddToConversationTarget,
  useAddToConversation,
} from "@/components/add-to-conversation/add-to-conversation";
import type { ConversationImage } from "@/lib/assistant/composer/conversation-item";
import type { ComposerIntake } from "@/components/composer/composer-external-files";
import { serializeCapsule, parseCapsules, hasCapsules, type QuoteCapsule } from "@/lib/assistant/capsules";
import { QUOTE_TOTAL_MAX, quoteLength } from "@/electron/shared/quote-limits";
import { splitQuoteCards } from "@/lib/assistant/composer/quote-cards";
import { CapsuleToken } from "./extensions/capsule-token";
import { ReferenceMention } from "@/components/workspace-references/reference-mention";

import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { StarterKit } from "@tiptap/starter-kit";
import { Placeholder } from "@tiptap/extension-placeholder";
import { ComposerEditorViewProvider } from "@/components/composer/composer-editor-context";
import {
  resolveComposerInsertionPosition,
  composerEnterAction,
  type ComposerSubmitIntent,
} from "@/components/composer/composer-editor-policy";
import {
  inlineComposerContent,
  insertionCommandContent,
  parseComposerDocument,
  serializeComposerDocument,
  shouldPreservePendingEditorValue,
} from "@/components/composer/composer-document";
import { useComposerFeedback } from "@/components/composer/composer-feedback";
import { useComposerInsertion } from "@/components/composer/composer-insertion-context";
import { formatKeys } from "@/lib/keyboard/shortcuts";
import { cn } from "@/lib/utils";

/** 输入框的占位文案：描述要做的事，并点出 `@` 引用（没有它用户发现不了这个入口）。 */
export const COMPOSER_PLACEHOLDER = "描述要做的事，输入 @ 引用工作区文件…";

/**
 * 一行起步、随内容长高到 `max-h-48` 后内部滚动，两端按滚动位置渐隐（`scroll-fade-mask`，写在编辑器
 * 自身的类上）；需要更大初始输入区的版面（新会话页）在外层设 `--composer-min-height`，
 * 不必另加类名。
 */
export const COMPOSER_EDITOR_CLASS_NAME =
  "text-foreground min-h-[var(--composer-min-height,2.5rem)] w-full bg-transparent px-2.5 py-2 text-base leading-6 outline-none focus-visible:outline-none data-[disabled=true]:cursor-not-allowed data-[disabled=true]:opacity-60";

/** 上下取 `scroll-fade-mask` 的渐隐长度（1.5rem = 24px）；左右保持 ProseMirror 默认值。 */
const SCROLL_FADE_CARET_MARGIN = { top: 24, bottom: 24, left: 5, right: 5 };

type ComposerEditorProps = {
  /** 编辑器里的正文（不含摘录：摘录画在卡片区，见 `quote-cards`）。 */
  value: string;
  onChange: (value: string) => void;
  /**
   * 别处加入或粘贴进来的摘录：交给卡片区的持有者合成正文，`rest` 是编辑器此刻的正文（受控值可能还没跟上刚才的输入）。
   * 编辑器自己不拼摘录标签：拼在正文末尾会落进结尾的代码块，卡片就没了。
   */
  onAddQuotes: (quotes: readonly QuoteCapsule[], rest: string) => void;
  /** 这条消息还放得下多少字的摘录。 */
  quoteRoom: number;
  onSubmit: (intent: ComposerSubmitIntent) => void;
  /** 拖放、粘贴的文件与「添加到对话」交来的图片：交给统一的附件接纳入口（`useComposerFiles`）。 */
  onExternalFiles: (items: readonly ComposerIntake[]) => void | Promise<void>;
  placeholder?: string;
  autoFocus?: boolean;
  disabled?: boolean;
  hydrating?: boolean;
  className?: string;
  "aria-label"?: string;
};

const composerExtensions = [
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    dropcursor: false,
    gapcursor: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    trailingNode: false,
    underline: false,
  }),
  CapsuleToken,
];

/**
 * 以 Tiptap 管理输入文档、选区和原子 token；对外仍只暴露纯文本及现有附件回调。
 * 后端事实、发送事务和本机进程边界均不由编辑器持有。
 */
export function ComposerEditor({
  value,
  onChange,
  onAddQuotes,
  quoteRoom,
  onSubmit,
  onExternalFiles,
  placeholder,
  autoFocus = false,
  disabled = false,
  hydrating = false,
  className,
  "aria-label": ariaLabel,
}: ComposerEditorProps) {
  const insertion = useComposerInsertion();
  const referenceBridge = useAddToConversation();
  const explicitTarget = useContext(AddToConversationTarget);
  const target = explicitTarget ?? referenceBridge?.target;
  const feedback = useComposerFeedback();
  const showFeedback = feedback.show;
  const isComposingRef = useRef(false);
  const hasCapturedSelectionRef = useRef(false);
  const lastPropValueRef = useRef(value);
  const pendingInternalValueRef = useRef<string | null>(null);
  const propsRef = useRef({
    onChange,
    onAddQuotes,
    quoteRoom,
    onSubmit,
    onExternalFiles,
    active: !referenceBridge || referenceBridge.target === target,
    disabled,
    placeholder,
  });
  propsRef.current = {
    onChange,
    onAddQuotes,
    quoteRoom,
    onSubmit,
    onExternalFiles,
    active: !referenceBridge || referenceBridge.target === target,
    disabled,
    placeholder,
  };

  const extensions = useMemo(
    () => [
      ...composerExtensions,
      Placeholder.configure({
        placeholder: () => propsRef.current.placeholder ?? "",
        showOnlyWhenEditable: false,
      }),
    ],
    [],
  );

  if (value !== lastPropValueRef.current) {
    lastPropValueRef.current = value;
    pendingInternalValueRef.current = null;
  }

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    content: parseComposerDocument(value),
    editable: !disabled,
    onUpdate: ({ editor: updatedEditor }) => {
      const nextValue = serializeComposerDocument(updatedEditor.getJSON());
      pendingInternalValueRef.current = nextValue;
      propsRef.current.onChange(nextValue);
    },
    editorProps: {
      // 让 useEditor 持续管理属性，保留 ProseMirror 类名且不被后续渲染覆盖。
      attributes: {
        class: cn(
          "cosir-composer-editor scroll-fade-mask min-w-0 max-h-48 w-full overflow-y-auto whitespace-pre-wrap break-words",
          className,
        ),
        role: "textbox",
        "aria-multiline": "true",
        "aria-disabled": String(disabled),
        "data-disabled": String(disabled),
        ...(placeholder ? { "aria-placeholder": placeholder } : {}),
        ...(ariaLabel ? { "aria-label": ariaLabel } : {}),
      },
      // 光标滚进视野时离上下边缘留出渐隐长度（`scroll-fade-mask` 的 1.5rem），正在编辑的行不会被淡化。
      scrollThreshold: SCROLL_FADE_CARET_MARGIN,
      scrollMargin: SCROLL_FADE_CARET_MARGIN,
      handleKeyDown: (_view, event) => {
        const current = propsRef.current;
        if (current.disabled) return false;
        const action = composerEnterAction(
          {
            key: event.key,
            code: event.code,
            shiftKey: event.shiftKey,
            metaKey: event.metaKey,
            ctrlKey: event.ctrlKey,
            altKey: event.altKey,
            defaultPrevented: event.defaultPrevented,
            nativeEvent: { isComposing: event.isComposing, keyCode: event.keyCode },
          },
          isComposingRef.current,
        );
        if (action === null) return false;
        event.preventDefault();
        // `ignore` 只吃掉按键：换行入口只有 ⌥Enter，别让编辑器自带的绑定再开一个（见 composerEnterAction）。
        if (action === "ignore") return true;
        if (action === "newline-hint") {
          // 按下 Shift+Enter 的这一刻意图最明确，提示说完就走（`hint` 自动消失）。
          showFeedback(`换行请按 ${formatKeys("alt+enter")}`, "hint");
          return true;
        }
        if (action === "newline") {
          editor?.commands.setHardBreak();
          return true;
        }
        current.onSubmit(action);
        return true;
      },
      clipboardTextSerializer: (slice) =>
        serializeComposerDocument({
          type: "doc",
          content: slice.content.toJSON(),
        }),
      handleDOMEvents: {
        paste: (_view, event) => acceptTransfer(event, event.clipboardData),
        drop: (_view, event) => acceptTransfer(event, event.dataTransfer),
        dragover: (_view, event) => {
          if (!event.dataTransfer?.types.includes("Files")) return false;
          event.preventDefault();
          return true;
        },
      },
      handlePaste: (_view, event) => {
        const text = event.clipboardData?.getData("text/plain") ?? "";
        if (!hasCapsules(text)) return false;
        event.preventDefault();
        const { quotes, rest } = splitQuoteCards(text);
        if (rest) editor?.chain().focus().insertContent(inlineComposerContent(rest)).run();
        appendQuoteCards(quotes);
        return true;
      },
    },
  });

  useEffect(() => {
    if (!editor) return;
    if (
      shouldPreservePendingEditorValue(
        value,
        lastPropValueRef.current,
        pendingInternalValueRef.current,
      )
    )
      return;
    if (value === pendingInternalValueRef.current)
      pendingInternalValueRef.current = null;
    if (serializeComposerDocument(editor.getJSON()) !== value) {
      editor.commands.setContent(parseComposerDocument(value), {
        emitUpdate: false,
      });
    }
  }, [editor, value]);

  useEffect(() => {
    if (!editor) return;
    // 可编辑状态切换不是用户编辑，不能把尚未同步的文档回写到受控草稿。
    editor.setEditable(!disabled, false);
  }, [disabled, editor]);

  /** 把摘录交给卡片区（排在最后）；不碰编辑器文档与焦点。 */
  function appendQuoteCards(quotes: readonly QuoteCapsule[]) {
    if (!editor || !quotes.length) return;
    propsRef.current.onAddQuotes(quotes, serializeComposerDocument(editor.getJSON()));
  }

  const insertCommand = useCallback(
    (command: Parameters<typeof insertionCommandContent>[0]) => {
      if (!editor || !editor.isEditable) return;
      const content = insertionCommandContent(command);
      if (content.length === 0) return;
      const position = resolveComposerInsertionPosition(
        hasCapturedSelectionRef.current,
        editor.state.selection.anchor,
        editor.state.doc.content.size,
      );
      editor
        .chain()
        .focus()
        .setTextSelection(position)
        .insertContent(content)
        .run();
      hasCapturedSelectionRef.current = true;
    },
    [editor],
  );

  useEffect(
    () => insertion.register(insertCommand, () => !!editor && !editor.isDestroyed && !propsRef.current.disabled && propsRef.current.active),
    [insertion, insertCommand],
  );

  useEffect(() => {
    if (
      !editor ||
      !referenceBridge ||
      !target ||
      referenceBridge.target !== target
    )
      return;
    return referenceBridge.register(target, (added) => {
      if (!editor.isEditable) {
        showFeedback("输入框暂不可编辑，请稍后添加引用");
        return;
      }
      // 摘录不插进编辑器：进卡片区（排在最后）；图片进附件（与拖放同一条接纳链路，守单条消息的图片上限）；
      // 其余照旧插在光标处。
      const images = added.filter((item): item is ConversationImage => item.kind === "image");
      const quotes = added.filter((item): item is QuoteCapsule => item.kind === "quote");
      // 选区在打开批注框之前就按同一个余量判断过；网页右键推来的没有那一步，在这里挡住。
      if (quotes.reduce((total, quote) => total + quoteLength(quote.text), 0) > propsRef.current.quoteRoom) {
        showFeedback(`一条消息的摘录最多 ${QUOTE_TOTAL_MAX.toLocaleString("en-US")} 字，这段放不下，没有添加`);
        return;
      }
      const capsules = added.filter((item): item is Exclude<typeof item, ConversationImage | QuoteCapsule> =>
        item.kind !== "image" && item.kind !== "quote");
      appendQuoteCards(quotes);
      // 与胶囊一致，加完光标就在输入框里，接着写问题；输入框被模态弹层挡着（全屏的输出阅读器里摘录）时不抢焦点。
      if (quotes.length && !capsules.length && !editor.view.dom.closest('[aria-hidden="true"], [inert]')) editor.commands.focus(hasCapturedSelectionRef.current ? null : "end");
      if (images.length) void propsRef.current.onExternalFiles(images);
      if (!capsules.length) return;
      const existing = new Set(
        parseCapsules(serializeComposerDocument(editor.getJSON())).flatMap(
          (segment) =>
            segment.type === "capsule" ? [serializeCapsule(segment.capsule)] : [],
        ),
      );
      const unique = capsules.filter((capsule) => {
        const key = serializeCapsule(capsule);
        if (existing.has(key)) return false;
        existing.add(key);
        return true;
      });
      const content = insertionCommandContent({ type: "insert-capsules", capsules: unique });
      if (content.length > 0) {
        const position = resolveComposerInsertionPosition(
          hasCapturedSelectionRef.current,
          editor.state.selection.anchor,
          editor.state.doc.content.size,
        );
        editor.chain().focus().setTextSelection(position).insertContent(content).run();
        hasCapturedSelectionRef.current = true;
      }
      if (!unique.length) showFeedback("这些引用已在当前草稿中");
    });
  }, [
    editor,
    referenceBridge?.register,
    referenceBridge?.target,
    target,
    showFeedback,
  ]);

  // 余量交给选区浮条：草稿里的摘录增减后，眼前的选区能不能摘录随之变化。
  useEffect(() => {
    if (target && referenceBridge?.target === target) referenceBridge.reportQuoteRoom(target, quoteRoom);
  }, [target, referenceBridge?.target, referenceBridge?.reportQuoteRoom, quoteRoom]);

  /** 文件事件只在这里读取；图片/普通文件策略及异步生命周期交给统一附件接入边界。 */
  const acceptTransfer = (event: ClipboardEvent | DragEvent, data: DataTransfer | null): boolean => {
    const files = [...(data?.files ?? [])];
    if (!files.length) return false;
    event.preventDefault();
    if (propsRef.current.disabled) {
      feedback.show("输入框暂不可编辑，请稍后添加附件");
      return true;
    }
    const text = data?.getData("text/plain") ?? "";
    if (text) {
      editor?.chain().focus().insertContent(insertionCommandContent({ type: "insert-text", text })).run();
      hasCapturedSelectionRef.current = true;
    }
    void propsRef.current.onExternalFiles(files);
    return true;
  };

  const captureUserSelection = (target: EventTarget | null) => {
    if (
      !editor ||
      !(target instanceof Node) ||
      !editor.view.dom.contains(target)
    )
      return;
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || !selection.anchorNode)
      return;
    if (!editor.view.dom.contains(selection.anchorNode)) return;
    hasCapturedSelectionRef.current = true;
  };

  useEffect(() => {
    // 从树导航打开会话时保留键盘焦点，避免异步挂载的输入框中断方向键与 Tab 操作；
    // 会话行的「…」菜单渲染在树外的 portal 里，也要排除，否则菜单会被抢焦点关闭。
    if (autoFocus && !document.activeElement?.closest('[role="tree"], [role="menu"]')) editor?.commands.focus();
  }, [autoFocus, editor]);

  const attachmentView = useMemo(() => ({ disabled, hydrating }), [disabled, hydrating]);

  return (
    <ComposerEditorViewProvider value={attachmentView}>
      <ReferenceMention
        editor={editor}
        bridge={referenceBridge}
        target={target ?? null}
      />
      <EditorContent
        editor={editor}
        onFocus={(event) => {
          captureUserSelection(event.target);
        }}
        onMouseUp={(event) => captureUserSelection(event.target)}
        onKeyUp={(event) => captureUserSelection(event.target)}
        onCompositionStart={() => {
          isComposingRef.current = true;
        }}
        onCompositionEnd={() => {
          isComposingRef.current = false;
        }}
      />
    </ComposerEditorViewProvider>
  );
}
