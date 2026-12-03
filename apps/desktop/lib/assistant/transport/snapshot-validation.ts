import { IMAGE_LOCATOR } from "@/lib/assistant/attachments/attachment-locator";
import type { TransportHistoryPage, TransportState } from "@/lib/assistant/contract";
import { FILE_KINDS } from "@/lib/api/workspace-files";

export class TransportSnapshotValidationError extends Error {
  constructor(path: string, expectation: string) {
    super(`后端对话快照无效：${path} 应为${expectation}`);
    this.name = "TransportSnapshotValidationError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new TransportSnapshotValidationError(path, "对象");
  return value;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function requireString(value: unknown, path: string): string {
  if (typeof value !== "string") throw new TransportSnapshotValidationError(path, "字符串");
  return value;
}

function requireNullableNonNegativeInteger(value: unknown, path: string): number | null {
  if (value === null) return null;
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new TransportSnapshotValidationError(path, "非负整数或 null");
  }
  return value as number;
}

function requirePositiveInteger(value: unknown, path: string): number {
  if (!Number.isInteger(value) || (value as number) < 1) {
    throw new TransportSnapshotValidationError(path, "正整数");
  }
  return value as number;
}

/** 子 Agent 卡片的状态是子 Session 的 Run 状态（不是工具状态），与后端 `RunStatus` 同一组值。 */
function requireKnownChildStatus(value: unknown, path: string): void {
  if (!(RUN_STATUSES as readonly unknown[]).includes(value)) {
    throw new TransportSnapshotValidationError(path, "Run 状态");
  }
}

function requireOptionalNonEmptyString(value: unknown, path: string): void {
  if (value !== undefined && (typeof value !== "string" || value.trim() === "")) {
    throw new TransportSnapshotValidationError(path, "非空字符串或 undefined");
  }
}

function validateDelegationDisplayData(data: Record<string, unknown>, path: string): void {
  const allowed = [
    "kind", "title", "child_agent_id", "delegation_id", "child_session_id",
    "status", "role", "writable_root",
  ];
  if (Object.keys(data).some((key) => !allowed.includes(key))) throw new TransportSnapshotValidationError(path, "已知字段");
  if (typeof data.title !== "string" || data.title.trim() === "") throw new TransportSnapshotValidationError(`${path}.title`, "非空字符串");
  requireOptionalNonEmptyString(data.child_agent_id, `${path}.child_agent_id`);
  requireOptionalNonEmptyString(data.role, `${path}.role`);
  requireOptionalNonEmptyString(data.writable_root, `${path}.writable_root`);
  if (data.delegation_id !== undefined) requirePositiveInteger(data.delegation_id, `${path}.delegation_id`);
  if (data.child_session_id !== undefined) requirePositiveInteger(data.child_session_id, `${path}.child_session_id`);
  if (data.status !== undefined) requireKnownChildStatus(data.status, `${path}.status`);
}

function validateSessionProposalDisplayData(data: Record<string, unknown>, path: string): void {
  requireExactKeys(data, ["kind", "title", "message", "context", "initiation", ...("background" in data ? ["background"] : [])], path);
  if (data.initiation !== "user_asked" && data.initiation !== "own_initiative") throw new TransportSnapshotValidationError(`${path}.initiation`, "user_asked 或 own_initiative");
  if (typeof data.title !== "string" || data.title.trim() === "") throw new TransportSnapshotValidationError(`${path}.title`, "非空字符串");
  requireString(data.message, `${path}.message`);
  requireOptionalNonEmptyString(data.background, `${path}.background`);
  if (data.context !== "fresh" && data.context !== "fork") throw new TransportSnapshotValidationError(`${path}.context`, "fresh 或 fork");
}

function validateAgentSessionResultDisplayData(data: Record<string, unknown>, path: string): void {
  requireExactKeys(data, [
    "kind", "operation", "session_id", "agent_name", ...(data.operation === "read" ? ["final_output", "end_reason"] : []),
  ], path);
  if (data.operation !== "send" && data.operation !== "read" && data.operation !== "stop") throw new TransportSnapshotValidationError(`${path}.operation`, "send、read 或 stop");
  requirePositiveInteger(data.session_id, `${path}.session_id`);
  if (data.agent_name !== null && (typeof data.agent_name !== "string" || data.agent_name.trim() === "")) throw new TransportSnapshotValidationError(`${path}.agent_name`, "非空字符串或 null");
  if (data.operation !== "read") return;
  if (data.final_output !== null && typeof data.final_output !== "string") throw new TransportSnapshotValidationError(`${path}.final_output`, "字符串或 null");
  if (data.end_reason !== null && typeof data.end_reason !== "string") throw new TransportSnapshotValidationError(`${path}.end_reason`, "字符串或 null");
}

const PROPOSAL_ITEM_TYPES = [
  "mcp_server", "mcp_server_enabled", "mcp_server_delete", "agent", "agent_delete",
  "document", "skill_import", "skill_enabled", "environment",
] as const;
const PROPOSAL_ACTIONS = ["add", "modify", "delete", "enable", "disable"] as const;

/**
 * 配置提议（`propose_configuration`）：条目与密钥槽的外形守在这里，条目 `payload` 按 `type` 各有形状、只作编辑器初值，
 * 只校验是对象（字段由各编辑器读取时容忍缺失）。字段同后端 `app/tools/display/configuration_proposal.py`。
 */
function validateConfigurationProposalDisplayData(data: Record<string, unknown>, path: string): void {
  requireExactKeys(data, ["kind", "title", "items", "secrets"], path);
  if (typeof data.title !== "string" || data.title.trim() === "") throw new TransportSnapshotValidationError(`${path}.title`, "非空字符串");
  if (!Array.isArray(data.items) || data.items.length === 0) throw new TransportSnapshotValidationError(`${path}.items`, "非空数组");
  const itemIds = new Set<string>();
  data.items.forEach((raw, index) => {
    const at = `${path}.items[${index}]`;
    const item = requireRecord(raw, at);
    requireExactKeys(item, ["id", "type", "action", "scope", "target", "payload", "preview", "secret_slots"], at);
    const id = requireString(item.id, `${at}.id`);
    if (id === "" || itemIds.has(id)) throw new TransportSnapshotValidationError(`${at}.id`, "非空且在提议内唯一");
    itemIds.add(id);
    if (!(PROPOSAL_ITEM_TYPES as readonly unknown[]).includes(item.type)) throw new TransportSnapshotValidationError(`${at}.type`, "已知条目类型");
    if (!(PROPOSAL_ACTIONS as readonly unknown[]).includes(item.action)) throw new TransportSnapshotValidationError(`${at}.action`, "已知动作");
    if (item.scope !== null && item.scope !== "system" && item.scope !== "workspace") throw new TransportSnapshotValidationError(`${at}.scope`, "system、workspace 或 null");
    requireString(item.target, `${at}.target`);
    requireRecord(item.payload, `${at}.payload`);
    requireRecord(item.preview, `${at}.preview`);
    if (!Array.isArray(item.secret_slots) || !item.secret_slots.every((slot) => typeof slot === "string")) {
      throw new TransportSnapshotValidationError(`${at}.secret_slots`, "字符串数组");
    }
  });
  if (!Array.isArray(data.secrets)) throw new TransportSnapshotValidationError(`${path}.secrets`, "数组");
  const slotIds = new Set<string>();
  data.secrets.forEach((raw, index) => {
    const at = `${path}.secrets[${index}]`;
    const slot = requireRecord(raw, at);
    requireExactKeys(slot, ["id", "label", "hint", "help_url", "variable", "configured"], at);
    const id = requireString(slot.id, `${at}.id`);
    if (id === "" || slotIds.has(id)) throw new TransportSnapshotValidationError(`${at}.id`, "非空且在提议内唯一");
    slotIds.add(id);
    if (requireString(slot.label, `${at}.label`).trim() === "") throw new TransportSnapshotValidationError(`${at}.label`, "非空字符串");
    for (const field of ["hint", "help_url"] as const) {
      if (slot[field] !== null) requireString(slot[field], `${at}.${field}`);
    }
    requireString(slot.variable, `${at}.variable`);
    if (typeof slot.configured !== "boolean") throw new TransportSnapshotValidationError(`${at}.configured`, "布尔值");
  });
}

const OUTCOME_STATES = ["needs_login", "applied", "dismissed", "superseded"] as const;
const ITEM_RESULTS = ["applied", "applied_edited", "skipped", "stale", "failed"] as const;
const ITEM_VERIFICATIONS = ["verified", "needs_login", "failed", null] as const;

function validateConfigurationOutcome(value: unknown, path: string): void {
  const outcome = requireRecord(value, path);
  requireExactKeys(outcome, ["state", "items"], path);
  if (!(OUTCOME_STATES as readonly unknown[]).includes(outcome.state)) throw new TransportSnapshotValidationError(`${path}.state`, "已知结局");
  if (!Array.isArray(outcome.items)) throw new TransportSnapshotValidationError(`${path}.items`, "数组");
  outcome.items.forEach((raw, index) => {
    const at = `${path}.items[${index}]`;
    const item = requireRecord(raw, at);
    requireExactKeys(item, ["id", "result", "verification", "message", "edited_fields"], at);
    requireString(item.id, `${at}.id`);
    if (!(ITEM_RESULTS as readonly unknown[]).includes(item.result)) throw new TransportSnapshotValidationError(`${at}.result`, "已知条目结局");
    if (!(ITEM_VERIFICATIONS as readonly unknown[]).includes(item.verification)) throw new TransportSnapshotValidationError(`${at}.verification`, "已知验证结果或 null");
    if (item.message !== null) requireString(item.message, `${at}.message`);
    if (!Array.isArray(item.edited_fields) || item.edited_fields.some((field) => typeof field !== "string")) throw new TransportSnapshotValidationError(`${at}.edited_fields`, "字符串数组");
  });
}

function validateDisplayData(value: unknown, path: string): void {
  if (value === null || value === undefined) return;
  const data = requireRecord(value, path);
  if (data.kind !== undefined && typeof data.kind !== "string") throw new TransportSnapshotValidationError(`${path}.kind`, "字符串");
  if (data.kind === "delegation-result") validateDelegationDisplayData(data, path);
  if (data.kind === "session-proposal") validateSessionProposalDisplayData(data, path);
  if (data.kind === "agent-session-result") validateAgentSessionResultDisplayData(data, path);
  if (data.kind === "configuration-proposal") validateConfigurationProposalDisplayData(data, path);
}

const USAGE_KEYS = [
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "cache_hit_tokens",
  "cache_write_tokens",
  "cache_miss_tokens",
  "reasoning_tokens",
] as const;

function validateLaunch(value: unknown, path: string): void {
  const launch = requireRecord(value, path);
  requireExactKeys(launch, ["modelConfigId", "reasoningEffort"], path);
  if (launch.modelConfigId !== null && (typeof launch.modelConfigId !== "string" || !launch.modelConfigId)) throw new TransportSnapshotValidationError(`${path}.modelConfigId`, "非空字符串或 null");
  if (launch.reasoningEffort !== null && typeof launch.reasoningEffort !== "string") throw new TransportSnapshotValidationError(`${path}.reasoningEffort`, "字符串或 null");
}

function requireExactKeys(value: Record<string, unknown>, keys: readonly string[], path: string): void {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new TransportSnapshotValidationError(path, `固定字段 ${keys.join(", ")}`);
  }
}

function validateError(value: unknown, path: string): void {
  const error = requireRecord(value, path);
  requireExactKeys(error, ["code", "message"], path);
  // 与后端 ``_validate_error`` 同口径：code 与 message 都必须是非空白字符串，空白文案会让
  // 界面渲染出没有内容的错误提示。
  if (requireString(error.code, `${path}.code`).trim() === "") {
    throw new TransportSnapshotValidationError(`${path}.code`, "非空白字符串");
  }
  if (requireString(error.message, `${path}.message`).trim() === "") {
    throw new TransportSnapshotValidationError(`${path}.message`, "非空白字符串");
  }
}

function validateUsage(value: unknown, path: string): void {
  const usage = requireRecord(value, path);
  requireExactKeys(usage, USAGE_KEYS, path);
  for (const key of USAGE_KEYS) {
    const count = usage[key];
    if (count === null) continue;
    if (!Number.isInteger(count) || (count as number) < 0) {
      throw new TransportSnapshotValidationError(`${path}.${key}`, "非负整数");
    }
  }
}

function validatePart(value: unknown, path: string): void {
  const part = requireRecord(value, path);
  const type = requireString(part.type, `${path}.type`);
  if (type === "text") {
    if (Object.keys(part).some((key) => !["type", "text", "status", "sourceSequence", "finalReply"].includes(key))) {
      throw new TransportSnapshotValidationError(path, "已知字段");
    }
    requireString(part.text, `${path}.text`);
    if (hasOwn(part, "finalReply") && typeof part.finalReply !== "boolean") throw new TransportSnapshotValidationError(path, "finalReply 布尔值");
    if (hasOwn(part, "sourceSequence") && (!Number.isInteger(part.sourceSequence) || Number(part.sourceSequence) < 0)) throw new TransportSnapshotValidationError(path, "sourceSequence 非负整数");
    if (hasOwn(part, "status") && part.status !== undefined && part.status !== "running" && part.status !== "completed") {
      throw new TransportSnapshotValidationError(`${path}.status`, "running 或 completed");
    }
    return;
  }
  if (type === "agent-message") {
    requireExactKeys(part, ["type", "id", "text", "source"], path);
    if (!requireString(part.id, `${path}.id`)) throw new TransportSnapshotValidationError(`${path}.id`, "非空字符串");
    requireString(part.text, `${path}.text`);
    validateSource(part.source, `${path}.source`);
    return;
  }
  if (type === "image") {
    requireExactKeys(part, ["type", "image"], path);
    const image = requireString(part.image, `${path}.image`);
    if (!IMAGE_LOCATOR.test(image)) {
      throw new TransportSnapshotValidationError(`${path}.image`, "合法的附件 locator");
    }
    return;
  }
  if (type !== "tool-call") throw new TransportSnapshotValidationError(`${path}.type`, "已知消息 part 类型");
  const allowed = ["type", "toolCallId", "toolName", "presentation", "status", "args", "error", "awaitingUser", "displayData", "background", "deliverables", "proposalOutcome", "configurationOutcome", "mcpSignIn", "startedAt"];
  if (Object.keys(part).some((key) => !allowed.includes(key))) throw new TransportSnapshotValidationError(path, "已知字段");
  requireString(part.toolCallId, `${path}.toolCallId`);
  requireString(part.toolName, `${path}.toolName`);
  if (!["activity", "standalone", "quiet"].includes(part.presentation as string)) throw new TransportSnapshotValidationError(path, "工具呈现类别");
  const status = requireString(part.status, `${path}.status`);
  if (!["pending", "running", "completed", "failed", "cancelled"].includes(status)) {
    throw new TransportSnapshotValidationError(`${path}.status`, "受支持的工具状态");
  }
  if (hasOwn(part, "args") && part.args !== null && !isRecord(part.args)) throw new TransportSnapshotValidationError(`${path}.args`, "对象或 null");
  if (hasOwn(part, "error") && part.error !== null && typeof part.error !== "string") throw new TransportSnapshotValidationError(`${path}.error`, "字符串或 null");
  // 后端每次显式写：缺省会让「排队待执行」与「等你操作」再次混在 pending 里。
  if (typeof part.awaitingUser !== "boolean") throw new TransportSnapshotValidationError(`${path}.awaitingUser`, "布尔值");
  if (hasOwn(part, "displayData")) validateDisplayData(part.displayData, `${path}.displayData`);
  if (hasOwn(part, "background")) validateBackgroundWork(part.background, `${path}.background`);
  if (hasOwn(part, "deliverables")) validateDeliverables(part.deliverables, `${path}.deliverables`);
  if (hasOwn(part, "proposalOutcome") && part.proposalOutcome !== "dismissed" && part.proposalOutcome !== "done_here") throw new TransportSnapshotValidationError(`${path}.proposalOutcome`, "dismissed 或 done_here");
  if (hasOwn(part, "configurationOutcome")) validateConfigurationOutcome(part.configurationOutcome, `${path}.configurationOutcome`);
  if (hasOwn(part, "mcpSignIn")) validateMCPSignIn(part.mcpSignIn, `${path}.mcpSignIn`);
  if (hasOwn(part, "startedAt") && part.startedAt !== null && (typeof part.startedAt !== "string" || !part.startedAt)) throw new TransportSnapshotValidationError(`${path}.startedAt`, "非空字符串或 null");
}

function validateMCPSignIn(value: unknown, path: string): void {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== "scope" && key !== "server")) throw new TransportSnapshotValidationError(path, "{scope, server}");
  if (value.scope !== "system" && value.scope !== "workspace") throw new TransportSnapshotValidationError(`${path}.scope`, "system 或 workspace");
  requireString(value.server, `${path}.server`);
}

const RUN_STATUSES = ["running", "suspended", "completed", "failed", "cancelled"] as const;
const TERMINAL_STATUSES = ["completed", "failed", "cancelled"] as const;

function validateMessageBody(message: Record<string, unknown>, path: string, seenIds: Set<string>): void {
  const id = requireString(message.id, `${path}.id`);
  if (id === "" || seenIds.has(id)) throw new TransportSnapshotValidationError(`${path}.id`, "非空且在 Session 内唯一");
  seenIds.add(id);
  if (message.role !== "user" && message.role !== "assistant") throw new TransportSnapshotValidationError(`${path}.role`, "user 或 assistant");
  if (!Array.isArray(message.parts)) throw new TransportSnapshotValidationError(`${path}.parts`, "数组");
  message.parts.forEach((part, index) => validatePart(part, `${path}.parts[${index}]`));
}

function validateOutcome(value: unknown, path: string): void {
  const outcome = requireRecord(value, path);
  requireExactKeys(outcome, ["status", "endReason", "error", "usage", "contextWindowTotal", "durationMs"], path);
  if (!(TERMINAL_STATUSES as readonly unknown[]).includes(outcome.status)) throw new TransportSnapshotValidationError(`${path}.status`, "Run 终态");
  if (outcome.endReason !== null && typeof outcome.endReason !== "string") throw new TransportSnapshotValidationError(`${path}.endReason`, "字符串或 null");
  if (outcome.error !== null) validateError(outcome.error, `${path}.error`);
  if (outcome.usage !== null) validateUsage(outcome.usage, `${path}.usage`);
  requireNullableNonNegativeInteger(outcome.contextWindowTotal, `${path}.contextWindowTotal`);
  if (requireNullableNonNegativeInteger(outcome.durationMs, `${path}.durationMs`) === null) {
    throw new TransportSnapshotValidationError(`${path}.durationMs`, "非负整数");
  }
}

function validateActivity(value: unknown, path: string): void {
  const activity = requireRecord(value, path);
  requireExactKeys(activity, ["status", "turn", "resumable", "endReason", "error", "usage", "contextWindowTotal", "launch", "startedAt", "modelActivity"], path);
  if (activity.modelActivity !== null) {
    const model = requireRecord(activity.modelActivity, `${path}.modelActivity`);
    requireExactKeys(model, ["stepId", "phase", "startedAt"], path);
    requireString(model.stepId, path);
    requireString(model.startedAt, path);
    if (activity.status !== "running" || !["waiting", "reasoning", "responding", "tool_call"].includes(model.phase as string)) throw new TransportSnapshotValidationError(path, "模型活动阶段");
  }
  if (activity.turn !== null) requirePositiveInteger(activity.turn, `${path}.turn`);
  if (typeof activity.resumable !== "boolean") throw new TransportSnapshotValidationError(`${path}.resumable`, "布尔值");
  if (!(RUN_STATUSES as readonly unknown[]).includes(activity.status)) throw new TransportSnapshotValidationError(`${path}.status`, "受支持的运行状态");
  if (activity.endReason !== null && typeof activity.endReason !== "string") throw new TransportSnapshotValidationError(`${path}.endReason`, "字符串或 null");
  if (activity.error !== null) validateError(activity.error, `${path}.error`);
  if (activity.usage !== null) validateUsage(activity.usage, `${path}.usage`);
  requireNullableNonNegativeInteger(activity.contextWindowTotal, `${path}.contextWindowTotal`);
  validateLaunch(activity.launch, `${path}.launch`);
  if (Number.isNaN(Date.parse(requireString(activity.startedAt, `${path}.startedAt`)))) {
    throw new TransportSnapshotValidationError(`${path}.startedAt`, "ISO 时间字符串");
  }
}

const TERMINAL_SESSION_STATUSES = ["starting", "running", "exited", "closed", "failed"] as const;
const TERMINAL_INTEGRATION_STATES = ["starting", "ready", "unavailable", "off"] as const;

function validateTerminalSession(value: unknown, path: string, seenIds: Set<string>): void {
  const session = requireRecord(value, path);
  requireExactKeys(session, [
    "terminalSessionId", "shellKind", "status", "endReason", "exitCode",
    "integration", "commandRunning", "prefillPending", "createdAt",
  ], path);
  const terminalSessionId = requireString(session.terminalSessionId, `${path}.terminalSessionId`);
  if (terminalSessionId === "" || seenIds.has(terminalSessionId)) throw new TransportSnapshotValidationError(`${path}.terminalSessionId`, "非空且在 Session 内唯一");
  seenIds.add(terminalSessionId);
  if (requireString(session.shellKind, `${path}.shellKind`).trim() === "") throw new TransportSnapshotValidationError(`${path}.shellKind`, "非空字符串");
  if (!(TERMINAL_SESSION_STATUSES as readonly unknown[]).includes(session.status)) throw new TransportSnapshotValidationError(`${path}.status`, "受支持的终端会话状态");
  if (session.endReason !== null && typeof session.endReason !== "string") throw new TransportSnapshotValidationError(`${path}.endReason`, "字符串或 null");
  if (session.exitCode !== null && !Number.isInteger(session.exitCode)) throw new TransportSnapshotValidationError(`${path}.exitCode`, "整数或 null");
  if (!(TERMINAL_INTEGRATION_STATES as readonly unknown[]).includes(session.integration)) throw new TransportSnapshotValidationError(`${path}.integration`, "受支持的集成状态");
  if (typeof session.commandRunning !== "boolean") throw new TransportSnapshotValidationError(`${path}.commandRunning`, "布尔值");
  if (typeof session.prefillPending !== "boolean") throw new TransportSnapshotValidationError(`${path}.prefillPending`, "布尔值");
  requireString(session.createdAt, `${path}.createdAt`);
}

const BACKGROUND_TASK_STATUSES = ["running", "settling", "completed", "cancelled"] as const;

const DELIVERABLE_FIELDS: Record<string, string[]> = {
  file: ["type", "key", "caption", "workspacePath", "absolutePath", "kind", "size", "width", "height"],
  directory: ["type", "key", "caption", "workspacePath", "absolutePath"],
  url: ["type", "key", "caption", "url"],
};

/** 交付记录按 `type` 精确校验：字段集合随类型而定（后端 `conversation_state_deliverable.py` 同一份契约）。 */
function validateDeliverables(value: unknown, path: string): void {
  if (!Array.isArray(value)) throw new TransportSnapshotValidationError(path, "数组");
  value.forEach((raw, index) => {
    const at = `${path}[${index}]`;
    const item = requireRecord(raw, at);
    const fields = typeof item.type === "string" ? DELIVERABLE_FIELDS[item.type] : undefined;
    if (!fields) throw new TransportSnapshotValidationError(`${at}.type`, "file、directory 或 url");
    requireExactKeys(item, fields, at);
    requireString(item.key, `${at}.key`);
    if (item.caption !== null) requireString(item.caption, `${at}.caption`);
    if (item.type === "url") {
      requireString(item.url, `${at}.url`);
      return;
    }
    if (item.workspacePath !== null) requireString(item.workspacePath, `${at}.workspacePath`);
    requireString(item.absolutePath, `${at}.absolutePath`);
    if (item.type === "file") {
      if (!(FILE_KINDS as readonly string[]).includes(item.kind as string)) throw new TransportSnapshotValidationError(`${at}.kind`, "已知文件类型");
      if (!Number.isInteger(item.size) || (item.size as number) < 0) throw new TransportSnapshotValidationError(`${at}.size`, "非负整数");
      for (const field of ["width", "height"] as const)
        if (item[field] !== null && (!Number.isInteger(item[field]) || (item[field] as number) < 1)) throw new TransportSnapshotValidationError(`${at}.${field}`, "正整数或 null");
    }
  });
}

function validateBackgroundWork(value: unknown, path: string): void {
  const work = requireRecord(value, path);
  requireExactKeys(work, ["label", "startedAt", "endedAt"], path);
  requireString(work.label, `${path}.label`);
  requireString(work.startedAt, `${path}.startedAt`);
  if (work.endedAt !== null) requireString(work.endedAt, `${path}.endedAt`);
}

function validateBackgroundTask(value: unknown, path: string, seenIds: Set<string>): void {
  const entry = requireRecord(value, path);
  requireExactKeys(entry, ["kind", "toolCallId", "turn", "inherited", "label", "status", "startedAt", "endedAt", "sessionId", "outstanding", "subtasks"], path);
  const toolCallId = requireString(entry.toolCallId, `${path}.toolCallId`);
  if (toolCallId === "" || seenIds.has(toolCallId)) throw new TransportSnapshotValidationError(`${path}.toolCallId`, "非空且在 Session 内唯一");
  seenIds.add(toolCallId);
  requirePositiveId(entry.turn, `${path}.turn`);
  if (typeof entry.inherited !== "boolean") throw new TransportSnapshotValidationError(`${path}.inherited`, "布尔值");
  requireString(entry.label, `${path}.label`);
  if (entry.kind === "command") {
    if (!(BACKGROUND_TASK_STATUSES as readonly unknown[]).includes(entry.status)) throw new TransportSnapshotValidationError(`${path}.status`, "受支持的后台工作状态");
    requireString(entry.startedAt, `${path}.startedAt`);
    if (entry.endedAt !== null) requireString(entry.endedAt, `${path}.endedAt`);
    if (entry.sessionId !== null || entry.subtasks !== null || entry.outstanding !== null) throw new TransportSnapshotValidationError(path, "命令条目的 sessionId、outstanding 与 subtasks 为 null");
  } else if (entry.kind === "session") {
    requirePositiveId(entry.sessionId, `${path}.sessionId`);
    if (entry.startedAt !== null || entry.endedAt !== null) throw new TransportSnapshotValidationError(path, "子 Agent 条目不带时间");
    if (typeof entry.outstanding !== "boolean") throw new TransportSnapshotValidationError(`${path}.outstanding`, "布尔值");
    if (!Array.isArray(entry.subtasks)) throw new TransportSnapshotValidationError(`${path}.subtasks`, "数组");
    entry.subtasks.forEach((subtask, index) => validateBackgroundSubtask(subtask, `${path}.subtasks[${index}]`));
    // 继承的子 Agent 带冻结结局、已了结；自己派生的不带状态（读会话状态推送）。
    if (entry.inherited ? !["completed", "failed"].includes(entry.status as string) || entry.outstanding || entry.subtasks.length > 0 : entry.status !== null) {
      throw new TransportSnapshotValidationError(path, entry.inherited ? "继承的子 Agent 带冻结结局且已了结" : "子 Agent 条目不带状态");
    }
  } else {
    throw new TransportSnapshotValidationError(`${path}.kind`, "command 或 session");
  }
}

function requirePositiveId(value: unknown, path: string): void {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new TransportSnapshotValidationError(path, "正整数");
}

function validateBackgroundSubtask(value: unknown, path: string): void {
  const subtask = requireRecord(value, path);
  requireExactKeys(subtask, ["kind", "toolCallId", "sessionId", "label", "startedAt"], path);
  requirePositiveId(subtask.sessionId, `${path}.sessionId`);
  requireString(subtask.label, `${path}.label`);
  if (subtask.kind === "command") {
    if (requireString(subtask.toolCallId, `${path}.toolCallId`) === "") throw new TransportSnapshotValidationError(`${path}.toolCallId`, "非空");
    requireString(subtask.startedAt, `${path}.startedAt`);
  } else if (subtask.kind === "session") {
    if (subtask.toolCallId !== null || subtask.startedAt !== null) throw new TransportSnapshotValidationError(path, "子项会话不带 toolCallId 与开始时间");
  } else {
    throw new TransportSnapshotValidationError(`${path}.kind`, "command 或 session");
  }
}

/**
 * 校验更早历史的一页。`loadedIds` 是已加载消息的 id：页里的消息必须与它们互不重复（页与窗口在完整
 * 历史里不重叠，重复说明位置已错乱）。
 */
export function parseHistoryPage(value: unknown, loadedIds: ReadonlySet<string>): TransportHistoryPage {
  const page = requireRecord(value, "history");
  requireExactKeys(page, ["messages", "messageOffset", "revision"], "history");
  validateMessages(page.messages, "history.messages", new Set(loadedIds));
  if (requireNullableNonNegativeInteger(page.messageOffset, "history.messageOffset") === null) throw new TransportSnapshotValidationError("history.messageOffset", "非负整数");
  if (requireNullableNonNegativeInteger(page.revision, "history.revision") === null) throw new TransportSnapshotValidationError("history.revision", "非负整数");
  return page as unknown as TransportHistoryPage;
}

function validateMessages(value: unknown, path: string, ids: Set<string>): void {
  if (!Array.isArray(value)) throw new TransportSnapshotValidationError(path, "数组");
  value.forEach((message, index) => validateMessage(message, `${path}[${index}]`, ids));
}

/** 任务卡只在 Agent 消息上（有 `source`）；字段同后端 `ConversationStateTask`。 */
function validateSessionTask(message: Record<string, unknown>, path: string): void {
  if (message.source === null) throw new TransportSnapshotValidationError(path, "只在 Agent 消息上");
  const task = requireRecord(message.task, path);
  requireExactKeys(task, ["title", "message", "context", ...("background" in task ? ["background"] : [])], path);
  if (typeof task.title !== "string" || !task.title) throw new TransportSnapshotValidationError(`${path}.title`, "非空字符串");
  requireString(task.message, `${path}.message`);
  if (task.context !== "fresh" && task.context !== "fork") throw new TransportSnapshotValidationError(`${path}.context`, "fresh 或 fork");
  requireOptionalNonEmptyString(task.background, `${path}.background`);
}

/** 应用配置的消息绑定只在用户自己的输入上（没有 `source`）；字段同后端 `ConversationStateConfigurationApplied`。 */
function validateConfigurationApplied(message: Record<string, unknown>, path: string): void {
  if (message.role !== "user" || message.source !== null) throw new TransportSnapshotValidationError(path, "只在用户输入上");
  const applied = requireRecord(message.configurationApplied, path);
  requireExactKeys(applied, ["toolCallId", "title", "applied", "failed", "needsLogin"], path);
  if (requireString(applied.toolCallId, `${path}.toolCallId`) === "") throw new TransportSnapshotValidationError(`${path}.toolCallId`, "非空字符串");
  requireString(applied.title, `${path}.title`);
  for (const field of ["applied", "failed", "needsLogin"] as const) {
    if (requireNullableNonNegativeInteger(applied[field], `${path}.${field}`) === null) throw new TransportSnapshotValidationError(`${path}.${field}`, "非负整数");
  }
}

function validateMessage(rawMessage: unknown, messagePath: string, ids: Set<string>): void {
  const message = requireRecord(rawMessage, messagePath);
  requireExactKeys(message, [
    "id", "role", "parts", "turn", "inherited", "outcome", "source", "clientMessageId",
    ...("task" in message ? ["task"] : []), ...("configurationApplied" in message ? ["configurationApplied"] : []),
  ], messagePath);
  if ("task" in message) validateSessionTask(message, `${messagePath}.task`);
  if ("configurationApplied" in message) validateConfigurationApplied(message, `${messagePath}.configurationApplied`);
  validateMessageBody(message, messagePath, ids);
  if (requireNullableNonNegativeInteger(message.turn, `${messagePath}.turn`) === null) {
    throw new TransportSnapshotValidationError(`${messagePath}.turn`, "非负整数");
  }
  if (typeof message.inherited !== "boolean") throw new TransportSnapshotValidationError(`${messagePath}.inherited`, "布尔值");
  if (message.outcome !== null) {
    if (message.role !== "assistant") throw new TransportSnapshotValidationError(`${messagePath}.outcome`, "user 消息上为 null");
    validateOutcome(message.outcome, `${messagePath}.outcome`);
  }
  if (message.source !== null) {
    if (message.role !== "user") throw new TransportSnapshotValidationError(`${messagePath}.source`, "assistant 消息上为 null");
    validateSource(message.source, `${messagePath}.source`);
  }
  if (message.clientMessageId !== null) {
    if (message.role !== "user") throw new TransportSnapshotValidationError(`${messagePath}.clientMessageId`, "assistant 消息上为 null");
    requireString(message.clientMessageId, `${messagePath}.clientMessageId`);
  }
}

function validateSource(value: unknown, path: string): void {
  const source = requireRecord(value, path);
  requireExactKeys(source, ["sessionId", "name", "report"], path);
  if (requireNullableNonNegativeInteger(source.sessionId, `${path}.sessionId`) === null) throw new TransportSnapshotValidationError(`${path}.sessionId`, "非负整数");
  requireString(source.name, `${path}.name`);
  if (source.report !== null) {
    const report = requireRecord(source.report, `${path}.report`);
    requireExactKeys(report, ["status", "ending"], `${path}.report`);
    if (report.status !== "completed" && report.status !== "failed") throw new TransportSnapshotValidationError(`${path}.report.status`, "completed 或 failed");
    if (report.ending !== "interim" && report.ending !== "final" && report.ending !== "paused") {
      throw new TransportSnapshotValidationError(`${path}.report.ending`, "interim、final 或 paused");
    }
  }
}

/**
 * 整帧增量应用后复用快照契约校验，成功后才能提交。普通消息增量只检查受影响的消息；
 * 消息身份变化时才核对其与其余消息的唯一性，逐 token 更新不扫描整段历史。
 * 根对象、消息列表、其他顶层字段或组被替换时走完整校验。
 */
export function validateTransportUpdate(previous: TransportState, next: TransportState, paths: readonly (readonly (string | number)[])[]): void {
  if (paths.some((path) => path[0] !== "messages" || typeof path[1] !== "number")) {
    parseTransportState(next);
    return;
  }
  const indexes = new Set(paths.map((path) => path[1] as number));
  const identityChanged = [...indexes].some((index) => next.messages[index]?.id !== previous.messages[index]?.id);
  const ids = identityChanged
    ? new Set([
      ...previous.messages.filter((_, index) => !indexes.has(index)).map((message) => message.id),
      ...next.queuedMessages.map((message) => message.id),
    ])
    : new Set<string>();
  for (const index of indexes) validateMessage(next.messages[index], `messages[${index}]`, ids);
}

/** 会话之间的来源与开出关系；已接受的提议每次调用至多一条（卡片按 `toolCallId` 找自己的条目）。 */
function validateLineage(value: unknown): void {
  const lineage = requireRecord(value, "lineage");
  requireExactKeys(lineage, ["startedSessions", ...(lineage.fork === undefined ? [] : ["fork"]), ...(lineage.startedBy === undefined ? [] : ["startedBy"])], "lineage");
  if (lineage.fork !== undefined) {
    const fork = requireRecord(lineage.fork, "lineage.fork");
    requireExactKeys(fork, ["sourceSessionId", "sourceTitle", "initialLaunch"], "lineage.fork");
    if (requireNullableNonNegativeInteger(fork.sourceSessionId, "lineage.fork.sourceSessionId") === null || typeof fork.sourceTitle !== "string") throw new TransportSnapshotValidationError("lineage.fork", "有效来源");
    validateLaunch(fork.initialLaunch, "lineage.fork.initialLaunch");
  }
  if (lineage.startedBy !== undefined) {
    const startedBy = requireRecord(lineage.startedBy, "lineage.startedBy");
    requireExactKeys(startedBy, ["sessionId", "title"], "lineage.startedBy");
    requirePositiveInteger(startedBy.sessionId, "lineage.startedBy.sessionId");
    if (startedBy.title !== null && typeof startedBy.title !== "string") throw new TransportSnapshotValidationError("lineage.startedBy.title", "字符串或 null");
  }
  if (!Array.isArray(lineage.startedSessions)) throw new TransportSnapshotValidationError("lineage.startedSessions", "数组");
  const toolCallIds = new Set<string>();
  lineage.startedSessions.forEach((raw, index) => {
    const path = `lineage.startedSessions[${index}]`;
    const entry = requireRecord(raw, path);
    requireExactKeys(entry, ["toolCallId", "sessionId"], path);
    const toolCallId = requireString(entry.toolCallId, `${path}.toolCallId`);
    if (toolCallId === "" || toolCallIds.has(toolCallId)) throw new TransportSnapshotValidationError(`${path}.toolCallId`, "非空且唯一");
    toolCallIds.add(toolCallId);
    requirePositiveInteger(entry.sessionId, `${path}.sessionId`);
  });
}

function validateTerminal(value: unknown): void {
  const terminal = requireRecord(value, "terminal");
  requireExactKeys(terminal, ["permissionMode", "sessions", "approvals"], "terminal");
  if (!["request_approval", "full_access"].includes(terminal.permissionMode as string)) throw new TransportSnapshotValidationError("terminal.permissionMode", "终端权限模式");
  if (!Array.isArray(terminal.sessions)) throw new TransportSnapshotValidationError("terminal.sessions", "数组");
  const sessionIds = new Set<string>();
  terminal.sessions.forEach((session, index) => validateTerminalSession(session, `terminal.sessions[${index}]`, sessionIds));
  if (!Array.isArray(terminal.approvals)) throw new TransportSnapshotValidationError("terminal.approvals", "数组");
  const approvalIds = new Set<string>();
  terminal.approvals.forEach((value, index) => {
    const path = `terminal.approvals[${index}]`;
    const row = requireRecord(value, path);
    requireExactKeys(row, ["id", "originSessionId", "originTitle", "toolCallId", "command", "shell", "cwd", "intent", "escalation"], path);
    for (const key of ["id", "originTitle", "toolCallId", "command", "shell", "cwd", "intent"]) requireString(row[key], `${path}.${key}`);
    if (!["in_sandbox", "no_sandbox"].includes(row.escalation as string)) throw new TransportSnapshotValidationError(`${path}.escalation`, "提权档位");
    if (typeof row.originSessionId !== "number" || !Number.isInteger(row.originSessionId) || row.originSessionId < 1) throw new TransportSnapshotValidationError(`${path}.originSessionId`, "有效的发起会话");
    // 与后端同一口径：id 非空且唯一（卡片按它作 key）。
    if (row.id === "" || approvalIds.has(row.id as string)) throw new TransportSnapshotValidationError(`${path}.id`, "非空且唯一");
    approvalIds.add(row.id as string);
  });
}

function validateBackground(value: unknown): void {
  const background = requireRecord(value, "background");
  requireExactKeys(background, ["tasks", "foregroundWaits"], "background");
  if (!Array.isArray(background.tasks)) throw new TransportSnapshotValidationError("background.tasks", "数组");
  const taskIds = new Set<string>();
  background.tasks.forEach((entry, index) => validateBackgroundTask(entry, `background.tasks[${index}]`, taskIds));
  if (!Array.isArray(background.foregroundWaits)) throw new TransportSnapshotValidationError("background.foregroundWaits", "数组");
  const foregroundIds = new Set<string>();
  background.foregroundWaits.forEach((value, index) => {
    const toolCallId = requireString(value, `background.foregroundWaits[${index}]`);
    if (toolCallId === "" || foregroundIds.has(toolCallId)) throw new TransportSnapshotValidationError(`background.foregroundWaits[${index}]`, "非空且在 Session 内唯一");
    foregroundIds.add(toolCallId);
  });
}

export function parseTransportState(value: unknown): TransportState {
  const state = requireRecord(value, "snapshot");
  requireExactKeys(state, ["title", "messages", "messageOffset", "queuedMessages", "activity", "deliverables", "lineage", "terminal", "background"], "snapshot");
  // 允许为空：未开始的会话还没有标题，首条用户输入并入时才命名。
  if (typeof state.title !== "string") throw new TransportSnapshotValidationError("title", "字符串");
  const ids = new Set<string>();
  validateMessages(state.messages, "messages", ids);
  if (requireNullableNonNegativeInteger(state.messageOffset, "messageOffset") === null) throw new TransportSnapshotValidationError("messageOffset", "非负整数");
  if (!Array.isArray(state.queuedMessages)) throw new TransportSnapshotValidationError("queuedMessages", "数组");
  state.queuedMessages.forEach((rawMessage, index) => {
    const path = `queuedMessages[${index}]`;
    const message = requireRecord(rawMessage, path);
    requireExactKeys(message, ["id", "role", "parts", "delivery", "clientMessageId", "source"], path);
    if (message.clientMessageId !== null) requireString(message.clientMessageId, `${path}.clientMessageId`);
    if (message.source !== null) validateSource(message.source, `${path}.source`);
    validateMessageBody(message, path, ids);
    if (message.delivery !== "immediate" && message.delivery !== "next_run") throw new TransportSnapshotValidationError(`${path}.delivery`, "immediate 或 next_run");
    if (message.role !== "user") throw new TransportSnapshotValidationError(`${path}.role`, "user");
  });
  if (state.activity !== null) validateActivity(state.activity, "activity");
  validateDeliverables(state.deliverables, "deliverables");
  const deliverableKeys = new Set((state.deliverables as { key: string }[]).map((item) => item.key));
  if (deliverableKeys.size !== (state.deliverables as unknown[]).length) throw new TransportSnapshotValidationError("deliverables", "key 不重复");
  validateLineage(state.lineage);
  validateTerminal(state.terminal);
  validateBackground(state.background);
  return state as unknown as TransportState;
}
