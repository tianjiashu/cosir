import type { TransportToolDisplayData } from "@/lib/assistant/contract";
import { countChanges, lineDiff } from "@/lib/configuration-proposal/line-diff";

/**
 * `propose_configuration` 的展示数据（后端 `configuration-proposal`）：提议摘要、条目与密钥槽。形状已由快照校验守住
 * （`snapshot-validation.ts`），这里只做类型收窄；条目 `payload` 按 `type` 各有形状，是编辑器的初值（只有业务字段），各编辑器读取时
 * 容忍缺字段；`preview` 是只给界面看的事实（文档原文、环境原值、导入的文件与冲突），`secret_slots` 是后端算好的引用到的密钥槽。
 */
export const CONFIGURATION_PROPOSAL_KIND = "configuration-proposal";

type ProposalItemType =
  | "mcp_server" | "mcp_server_enabled" | "mcp_server_delete" | "agent" | "agent_delete"
  | "document" | "skill_import" | "skill_enabled" | "environment";

export type ProposalItem = {
  id: string;
  type: ProposalItemType;
  action: "add" | "modify" | "delete" | "enable" | "disable";
  scope: "system" | "workspace" | null;
  /** 用户认得的名字（服务名、Agent ID、文档名……）。 */
  target: string;
  payload: Record<string, unknown>;
  preview: Record<string, unknown>;
  secret_slots: string[];
};

/** 密钥槽：值只在用户这台电脑上，随「应用」一起交给后端写入，界面草稿只在内存里。 */
export type SecretSlot = {
  id: string;
  label: string;
  hint: string | null;
  help_url: string | null;
  /** 写入的环境变量名（MCP 的 `${VAR}` 引用它）。 */
  variable: string;
  /** 这个变量已有值：默认沿用，用户可选择替换。 */
  configured: boolean;
};

export type ConfigurationProposal = {
  kind: typeof CONFIGURATION_PROPOSAL_KIND;
  title: string;
  items: ProposalItem[];
  secrets: SecretSlot[];
};

export function readConfigurationProposal(data: TransportToolDisplayData | null | undefined): ConfigurationProposal | null {
  return data?.kind === CONFIGURATION_PROPOSAL_KIND ? (data as unknown as ConfigurationProposal) : null;
}

const TYPE_LABELS: Record<ProposalItemType, string> = {
  mcp_server: "MCP 服务",
  mcp_server_enabled: "MCP 服务",
  mcp_server_delete: "MCP 服务",
  agent: "子 Agent",
  agent_delete: "子 Agent",
  document: "文档",
  skill_import: "Skill",
  skill_enabled: "Skill",
  environment: "环境",
};

const ACTION_LABELS: Record<ProposalItem["action"], string> = {
  add: "新增",
  modify: "修改",
  delete: "删除",
  enable: "启用",
  disable: "停用",
};

/** 文档条目的类型名直接是文档本身（「AGENTS.md」），用户不认「文档」这个统称。 */
const DOCUMENT_LABELS: Record<string, string> = {
  global_instructions: "AGENTS.md",
  workspace_instructions: "AGENTS.md",
  main_agent_prompt: "主 Agent 提示词",
  fileignore: ".fileignore",
};

export function itemTypeLabel(item: ProposalItem): string {
  if (item.type === "document") return DOCUMENT_LABELS[String(item.payload.document)] ?? TYPE_LABELS.document;
  return TYPE_LABELS[item.type];
}

/** 行上「类型 · 目标」里的类型：目标本身就是类型名时（文档条目的目标常是「AGENTS.md」）不再重复，返回 null。 */
export function itemKindBeforeTarget(item: ProposalItem): string | null {
  const label = itemTypeLabel(item);
  return label === item.target ? null : label;
}

export function itemActionLabel(item: ProposalItem): string {
  return ACTION_LABELS[item.action];
}

export function scopeLabel(scope: ProposalItem["scope"]): string | null {
  if (scope === "system") return "所有工作区";
  if (scope === "workspace") return "仅这个工作区";
  return null;
}

/** 文档条目的增删行数：提议时的原文（`preview.before`）对比现在的新内容（用户可能改过）。 */
export function documentLineCounts(item: ProposalItem, payload: Record<string, unknown> = item.payload): { added: number; removed: number } | null {
  if (item.type !== "document" || typeof item.preview.before !== "string" || typeof payload.after !== "string") return null;
  return countChanges(lineDiff(item.preview.before, payload.after));
}

/**
 * 条目引用到的密钥槽：引用关系由后端按连接时的同一口径算好（`secret_slots`），前端不再自己解析 `${变量}`。
 * 一个槽只在勾选了引用它的条目时才必填；没有任何条目引用的槽视作整个提议都要它。
 */
export function slotsOf(item: ProposalItem, slots: readonly SecretSlot[]): SecretSlot[] {
  return slots.filter((slot) => item.secret_slots.includes(slot.id));
}
