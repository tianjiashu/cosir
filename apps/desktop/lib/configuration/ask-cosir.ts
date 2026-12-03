import { useCallback } from "react";
import { useNavigate } from "react-router-dom";

import { prefillSessionComposer } from "@/lib/assistant/composer/composer-prefill";
import { getOrCreateUnstartedSession } from "@/lib/api/workspaces";
import { useLastWorkspaceStore } from "@/lib/last-workspace-store";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";

/**
 * 把用户引到 Agent 的预填文案（配置页入口与提议卡的修复、重新提议）：只在这一处（设计 3.1）。用户在输入框里补完再发，不自动发送。
 */
export const ASK_COSIR_PROMPTS = {
  addMcpServer: "帮我接入一个 MCP 服务：",
  troubleshootMcpServer: (name: string, reason: string | null) => `MCP 服务 ${name} 连不上${reason ? `（${reason}）` : ""}，帮我排查并修好。`,
  writeSkill: "帮我写一个 Skill：",
  designAgent: "帮我设计一个子 Agent：",
  connectModel: "帮我接入一个模型：",
  /** 提议卡「让 Cosir 修复」：点名没成功的条目与原因（`目标：原因`）。 */
  fixProposal: (title: string, failures: readonly string[]) => `「${title}」有 ${failures.length} 项没成功（${failures.join("；")}），帮我修好。`,
  /** 提议卡「让 Cosir 重新提议」：点名在提议之后被改过的条目。 */
  reproposeStale: (title: string, targets: readonly string[]) => `「${title}」里的 ${targets.join("、")} 在提议之后被改过，按现在的配置重新提议。`,
} as const;

/** 入口按钮上的文字，与预填文案成对。 */
export const ASK_COSIR_LABELS = {
  addMcpServer: "让 Cosir 帮我添加",
  troubleshootMcpServer: "让 Cosir 排查",
  writeSkill: "让 Cosir 帮我写",
  designAgent: "让 Cosir 帮我设计",
  connectModel: "让 Cosir 帮我接入",
} as const;

/**
 * 打开工作区未开始的会话（新会话页，`PUT /workspaces/{id}/unstarted-session`，每个工作区至多一个、反复复用），把预填文字放进
 * 输入框并聚焦。`workspaceId` 为 null（系统配置页没有当前工作区）时取最近使用的工作区；一个都没有就提示先添加。
 */
export function useAskCosir(): (prompt: string, workspaceId: number | null) => Promise<void> {
  const navigate = useNavigate();
  return useCallback(async (prompt, workspaceId) => {
    const target = workspaceId ?? useLastWorkspaceStore.getState().workspaceId;
    if (target === null) {
      notify.info("还没有工作区", { description: "先添加一个工作区，再让 Cosir 帮你配置" });
      return;
    }
    try {
      const session = await getOrCreateUnstartedSession(target);
      navigate(`/sessions/${session.session_id}`);
      // 等会话页挂上：已挂着就并进输入框并聚焦，还没挂就进它的草稿，挂载时恢复并自动聚焦。
      await new Promise((resolve) => requestAnimationFrame(resolve));
      await prefillSessionComposer(session.session_id, prompt);
      void frontendLog("INFO", "ask_cosir_opened", "从配置页打开新会话并预填输入框", { data: { workspaceId: target, sessionId: session.session_id } });
    } catch (error) {
      void frontendLog("ERROR", "ask_cosir_failed", "从配置页打开新会话失败", { data: { workspaceId: target }, error });
      notify.error("没能打开新会话", { error, fallback: "请稍后重试" });
    }
  }, [navigate]);
}
