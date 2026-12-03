import { beginCommand, finishCommand, proposalTarget, useCommandRequests, type ProposalCommand } from "@/lib/assistant/command-request-store";
import type { TransportRunLaunch } from "@/lib/assistant/contract";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { postConfigurationProposalCommand } from "@/lib/assistant/session-commands";
import { HttpError } from "@/lib/http/http-error";
import { frontendLog } from "@/lib/logging/frontend-log";
import { newTraceId } from "@/lib/logging/trace-id";
import { applyRequestItems } from "./proposal-card-state";
import type { ConfigurationProposal } from "./proposal-display";
import { forgetProposalSecrets, readProposalDraft, setProposalProblem } from "./proposal-draft-store";

/**
 * 配置提议三个用户命令（apply / finish / dismiss）的编排；寻址与请求只经 `session-commands.ts`
 * 的 `postConfigurationProposalCommand`。结局随快照推回（part 的 `configurationOutcome`），这里不乐观改卡片。
 *
 * 进行中的暂态在 command-request-store 的 `proposal-*` 槽位：对话卡与工作台标签看到同一个「应用中」，切换视图不丢。三个命令
 * 互斥（同一提议任一在途时不发下一个）：后端同样会以 409 拒绝，但前端先挡住，免得「应用」与「不用了」同时在途。
 *
 * 应用与完成要写配置并当场验证（MCP 连接），可能要几十秒，时限放宽；它们不是幂等的，但后端对已有结局的提议回 409
 * `PROPOSAL_UNAVAILABLE`，超时后重试不会写两次。被拒（409 / 400 `CONFIGURATION_INVALID`）的原因记进草稿的 `problem`，卡片与
 * 工作台底栏都读它；结果未知（网络、超时）同样记下，槽位转为可重试。
 *
 * 密钥值只在请求体里，日志只记条目数与密钥槽数（`requestOk` 也不记请求体）。
 */
const TIMEOUTS: Record<ProposalCommand, number> = { apply: 120_000, finish: 120_000, dismiss: 15_000 };
const COMMANDS: readonly ProposalCommand[] = ["apply", "finish", "dismiss"];
const ACTION_LABELS: Record<ProposalCommand, string> = { apply: "应用", finish: "完成", dismiss: "放弃" };

type Launch = Pick<TransportRunLaunch, "reasoningEffort"> & { modelConfigId: string };

/**
 * 这个提议是否有命令正在发送。只看 `sending`：受理后的槽位停在 `syncing` 等快照（见 command-request-store），那时已轮到下一步
 * （应用受理、待登录之后的完成），不能把它当成在途挡住。
 */
function proposalCommandSending(sessionId: number, toolCallId: string): boolean {
  const bucket = useCommandRequests.getState().sessions[sessionId];
  return COMMANDS.some((name) => bucket?.[proposalTarget(name, toolCallId)]?.phase === "sending");
}

export function applyConfigurationProposal(sessionId: number, toolCallId: string, proposal: ConfigurationProposal, launch: Launch): Promise<boolean> {
  const body = { ...applyRequestItems(proposal, readProposalDraft(sessionId, toolCallId)), ...launch };
  return runProposalCommand(sessionId, toolCallId, "apply", body, { items: body.items.length, secrets: Object.keys(body.secrets).length });
}

/** 待登录的条目都授权或跳过之后：后端按本机测试记录重算逐项结局并发出应用消息。 */
export function finishConfigurationProposal(sessionId: number, toolCallId: string, launch: Launch): Promise<boolean> {
  return runProposalCommand(sessionId, toolCallId, "finish", launch);
}

export function dismissConfigurationProposal(sessionId: number, toolCallId: string): Promise<boolean> {
  return runProposalCommand(sessionId, toolCallId, "dismiss");
}

/** 返回是否已被后端受理；被拒、结果未知或已有命令在途时为 false（原因已记进草稿）。 */
async function runProposalCommand(sessionId: number, toolCallId: string, command: ProposalCommand, body?: unknown, logData: Record<string, unknown> = {}): Promise<boolean> {
  if (proposalCommandSending(sessionId, toolCallId)) return false;
  const target = proposalTarget(command, toolCallId);
  const request = beginCommand(sessionId, target);
  if (!request) return false;
  setProposalProblem(sessionId, toolCallId, null);
  const traceId = newTraceId();
  void frontendLog("INFO", "configuration_proposal_command_requested", "用户对配置提议发起命令", { traceId, data: { sessionId, toolCallId, command, ...logData } });
  try {
    await postConfigurationProposalCommand(sessionId, toolCallId, command, body, { traceId, timeoutMs: TIMEOUTS[command] });
  } catch (error) {
    const rejected = error instanceof HttpError;
    const message = problemOf(error, command);
    finishCommand(sessionId, target, request, rejected ? "rejected" : "unknown", message);
    setProposalProblem(sessionId, toolCallId, message);
    void frontendLog(rejected ? "INFO" : "WARNING", "configuration_proposal_command_failed", "配置提议命令没有被受理", {
      traceId, data: { sessionId, toolCallId, command, status: rejected ? error.status : null, code: rejected ? error.code : null },
    });
    return false;
  }
  finishCommand(sessionId, target, request, "accepted");
  if (command === "apply") forgetProposalSecrets(sessionId, toolCallId);
  return true;
}

function problemOf(error: unknown, command: ProposalCommand): string {
  if (error instanceof HttpError && error.code === "PROPOSAL_UNAVAILABLE") return "这次提议已不可用";
  return userErrorMessage(error, error instanceof HttpError
    ? `${ACTION_LABELS[command]}被拒绝，请重试`
    : `${ACTION_LABELS[command]}未能确认，请检查本机后端连接后重试`);
}
