import { useRef } from "react";

import { useAddToConversation } from "@/components/add-to-conversation/add-to-conversation";
import { addComposerFiles } from "./assistant-composer-attachments";
import { summarizeComposerFileProblems, type ComposerIntake } from "./composer-external-files";
import { useComposerImages } from "./composer-images";
import { useComposerFeedback } from "./composer-feedback";
import { insertCapsules, useComposerInsertion } from "./composer-insertion-context";
import { frontendLog } from "@/lib/logging/frontend-log";

/**
 * 附件按钮、粘贴、拖放与「添加到对话」交来的图片的唯一接纳入口；反馈和胶囊只交给仍可编辑的原会话，迟到结果只记录。
 * 工作区内的本机路径按前台会话的工作区（`AddToConversation.fileScope`，与这个输入框同属一个会话）换成工作区引用；
 * 工作区归属还在加载时按本机文件处理。
 */
export function useComposerFiles() {
  const images = useComposerImages();
  const insertion = useComposerInsertion();
  const feedback = useComposerFeedback();
  const workspaceRoot = useAddToConversation()?.fileScope?.rootPath ?? null;
  // 几次接纳可以并发（连推截图），完成顺序不等于开始顺序：先开始、后完成的成功不能清掉后开始的那次留下的拒绝提示，
  // 否则用户看不到「已跳过」。按开始顺序编号，只有比提示更晚开始的接纳成功才清掉它。
  const order = useRef({ started: 0, shownBy: 0 });
  return async (items: readonly ComposerIntake[]) => {
    const seq = ++order.current.started;
    const result = await addComposerFiles(items, { images, isCurrent: insertion.isAvailable, workspaceRoot });
    if (!insertion.isAvailable()) {
      void frontendLog("INFO", "composer_attachment_selection_discarded", "原输入会话已关闭或禁用，忽略迟到的附件", {
        data: { count: items.length },
      });
      return;
    }
    insertCapsules(insertion.dispatch, result.capsules);
    const message = summarizeComposerFileProblems(result.problems);
    if (message) {
      order.current.shownBy = Math.max(order.current.shownBy, seq);
      feedback.show(message);
      void frontendLog("WARNING", "composer_files_rejected", "部分附件未接纳", { data: { problems: result.problems } });
    } else if (seq > order.current.shownBy) feedback.clear();
  };
}
