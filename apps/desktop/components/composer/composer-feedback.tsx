import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type PropsWithChildren } from "react";
import { XIcon } from "lucide-react";

import { cn } from "@/lib/utils";

/**
 * `error` 是入口拒绝（附件不合规等）：用户必须知道发生了什么，留在原地直到手动关掉。
 * `hint` 是按错键时的一次性提醒：说完就走，不占位、不打断，也不给关闭按钮——留着反而要多按一次。
 */
export type ComposerFeedbackTone = "error" | "hint";

/** 提醒读完就够了，再久就成了噪音。 */
const HINT_DISMISS_MS = 2000;

type ComposerFeedbackValue = {
  message: string | null;
  tone: ComposerFeedbackTone;
  show: (message: string, tone?: ComposerFeedbackTone) => void;
  clear: () => void;
};

const ComposerFeedbackContext = createContext<ComposerFeedbackValue | null>(null);

export function ComposerFeedbackProvider({ children }: PropsWithChildren) {
  const [current, setCurrent] = useState<{ message: string; tone: ComposerFeedbackTone } | null>(null);
  const dismissRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopDismiss = useCallback(() => {
    if (dismissRef.current === null) return;
    clearTimeout(dismissRef.current);
    dismissRef.current = null;
  }, []);

  const clear = useCallback(() => {
    stopDismiss();
    setCurrent(null);
  }, [stopDismiss]);

  const show = useCallback(
    (message: string, tone: ComposerFeedbackTone = "error") => {
      // 后一条顶掉前一条：连按两次只留最后一条，计时也跟着重来。
      stopDismiss();
      if (tone === "hint") {
        dismissRef.current = setTimeout(() => {
          dismissRef.current = null;
          setCurrent(null);
        }, HINT_DISMISS_MS);
      }
      setCurrent({ message, tone });
    },
    [stopDismiss],
  );

  useEffect(() => stopDismiss, [stopDismiss]);

  const value = useMemo(
    () => ({ message: current?.message ?? null, tone: current?.tone ?? "error", show, clear }),
    [clear, current, show],
  );

  return <ComposerFeedbackContext.Provider value={value}>{children}</ComposerFeedbackContext.Provider>;
}

export function useComposerFeedback() {
  const context = useContext(ComposerFeedbackContext);
  if (!context) throw new Error("ComposerFeedbackProvider is required for composer feedback");
  return context;
}

export function ComposerFeedback() {
  const { message, tone, clear } = useComposerFeedback();
  if (!message) return null;
  const hint = tone === "hint";

  return (
    // 提醒用 status 礼貌通告，不打断屏幕阅读器正在读的内容；拒绝用 alert，必须立刻听到。
    <div
      role={hint ? "status" : "alert"}
      className={cn(
        "flex min-w-0 items-center gap-2 px-2 text-xs",
        hint ? "text-muted-foreground" : "text-destructive",
      )}
    >
      <span className="min-w-0 flex-1 break-words">{message}</span>
      {!hint && (
        <button
          type="button"
          className="focus-visible:ring-ring/50 inline-flex size-6 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2"
          aria-label="关闭提示"
          onClick={clear}
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
