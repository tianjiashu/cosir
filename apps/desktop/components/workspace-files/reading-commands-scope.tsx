import { useCallback, useRef, type ReactNode, type Ref } from "react";

import { matchesShortcut } from "@/lib/keyboard/shortcuts";
import { READING_COMMAND_SHORTCUTS, READING_COMMANDS, ReadingCommandsContext, type ReadingCommand, type ReadingCommandRegistry } from "@/lib/workspace-files/reading-commands";

/**
 * 文件浏览器的根元素，也是阅读器快捷命令的按键边界（`reading-commands`）：在捕获阶段拦下登记过的按键，交给当前
 * 阅读器注册的动作。快捷键因此只在文件浏览器内生效，不监听整个窗口；没有注册动作的按键照常传递。
 *
 * 根元素可聚焦（`tabIndex=-1`，不进 Tab 序列）：点正文里不可聚焦的地方（渲染的标题、表格）时焦点落在这里而不是
 * `body`，之后的 Ctrl/Cmd+F 才会经过这道边界。
 */
export function ReadingCommandsScope({ ref, testId, children }: {
  ref?: Ref<HTMLDivElement>;
  /** 外层是哪种阅读面（文件浏览器、本机文件），测试按它找。 */
  testId: string;
  children: ReactNode;
}) {
  const actions = useRef<Partial<Record<ReadingCommand, () => void>>>({});
  const register = useCallback<ReadingCommandRegistry>((command, action) => {
    if (action) actions.current[command] = action;
    else delete actions.current[command];
  }, []);
  return (
    <ReadingCommandsContext.Provider value={register}>
      <div
        ref={ref}
        data-testid={testId}
        tabIndex={-1}
        className="flex h-full min-h-0 flex-col outline-none"
        onKeyDownCapture={(event) => {
          const command = READING_COMMANDS.find((candidate) => matchesShortcut(event, READING_COMMAND_SHORTCUTS[candidate]));
          const action = command && actions.current[command];
          if (!action) return;
          event.preventDefault();
          event.stopPropagation();
          action();
        }}
      >
        {children}
      </div>
    </ReadingCommandsContext.Provider>
  );
}
