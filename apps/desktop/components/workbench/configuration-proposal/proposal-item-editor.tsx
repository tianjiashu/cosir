import { useQuery } from "@tanstack/react-query";
import { Loader2Icon, RotateCcwIcon, WrenchIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { AgentConfigurationForm } from "@/components/configuration/agents/agent-configuration-form";
import { MCPServerFields } from "@/components/configuration/mcp/mcp-server-fields";
import { MCPServerStatusLine } from "@/components/configuration/mcp/mcp-server-status";
import { useMCPServerTests } from "@/components/configuration/mcp/use-mcp-server-tests";
import { SecretSlotField } from "@/components/conversation/tools/configuration-proposal/secret-slot";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ErrorState, LoadingState } from "@/components/ui/state-panel";
import { createAgentEditorSession } from "@/lib/agent-editor/agent-editor-session";
import type { AgentConfigurationInput } from "@/lib/api/configuration";
import type { MCPServerConfiguration } from "@/lib/api/extensions";
import { effectivePayload } from "@/lib/configuration-proposal/proposal-card-state";
import { itemActionLabel, itemKindBeforeTarget, itemTypeLabel, scopeLabel, slotsOf, type ConfigurationProposal, type ProposalItem, type SecretSlot } from "@/lib/configuration-proposal/proposal-display";
import { setItemPayload, type ProposalDraft } from "@/lib/configuration-proposal/proposal-draft-store";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { fromDraft, toDraft, type ServerDraft } from "@/lib/mcp/server-draft";
import { isTestInProgress } from "@/lib/mcp/server-test-controller";
import { toolGroupsQueryOptions } from "@/lib/query/query-options";
import { cn } from "@/lib/utils";
import { DocumentDiff } from "./document-diff";

type EditorProps = {
  sessionId: number;
  toolCallId: string;
  proposal: ConfigurationProposal;
  item: ProposalItem;
  draft: ProposalDraft;
  workspaceId: number;
  readOnly: boolean;
};

/** 作用域的完整说法（设计 3.6）：工作区级配置会随仓库共享，要让人知道。 */
const SCOPE_NOTE = { system: "所有工作区", workspace: "仅这个工作区（会随仓库共享）" } as const;

/**
 * 工作台右栏：选中条目的表单，按条目 `type` 选编辑器，直接复用配置页的字段（MCP 服务的 `MCPServerFields`、子 Agent 的
 * `AgentConfigurationForm`），以草稿模式打开：初值是 Agent 给的 payload，改动写回提议草稿（`setItemPayload`，与原值相同时撤回），
 * 应用时随请求体交给后端；配置文件在应用前不变。改过的条目在标题下列出改了哪些字段，可整项还原。
 *
 * 作用域不在这里改：契约里应用请求只带条目 id 与 payload，作用域是提议的一部分，要换让 Cosir 重新提议。
 */
export function ProposalItemEditor(props: EditorProps) {
  const { item, draft, readOnly, sessionId, toolCallId } = props;
  const payload = effectivePayload(item, draft);
  const edited = item.id in draft.payloads ? changedFields(item.payload, payload) : [];
  // 还原这一项会换掉 payload：换 key 让持有本地表单状态的编辑器从原值重新开始（只在还原时换，打字不重挂、不丢焦点）。
  const [resets, setResets] = useState(0);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <header className="flex min-w-0 flex-col gap-1">
        <h3 className="text-foreground text-sm font-medium">{itemActionLabel(item)} {itemKindBeforeTarget(item) && `${itemKindBeforeTarget(item)} · `}<code className="font-mono">{item.target}</code></h3>
        <p className="text-muted-foreground text-xs">
          {item.scope ? `作用域：${SCOPE_NOTE[item.scope]} · ` : ""}由 Cosir 预填，应用前不会写入
        </p>
        {edited.length > 0 && (
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <span className="text-muted-foreground min-w-0 truncate">你改了：{edited.join("、")}</span>
            {!readOnly && (
              <Button type="button" variant="ghost" size="xs" onClick={() => { setItemPayload(sessionId, toolCallId, item.id, null); setResets(resets + 1); }}>
                <RotateCcwIcon />还原这一项
              </Button>
            )}
          </div>
        )}
      </header>
      <fieldset disabled={readOnly} className="m-0 min-w-0 border-0 p-0">
        <ItemBody key={`${item.id}:${resets}`} {...props} payload={payload} />
      </fieldset>
    </div>
  );
}

function ItemBody(props: EditorProps & { payload: Record<string, unknown> }) {
  const { item, payload, sessionId, toolCallId } = props;
  const write = (next: Record<string, unknown>) => setItemPayload(sessionId, toolCallId, item.id, sameJson(next, item.payload) ? null : next);
  switch (item.type) {
    case "mcp_server": return <McpServerEditor {...props} write={write} />;
    case "agent": return <AgentEditor {...props} write={write} />;
    case "document": return (
      <DocumentDiff before={str(item.preview.before)} after={str(payload.after)} readOnly={props.readOnly}
        onChange={(after) => write({ ...payload, after })} />
    );
    case "skill_import": return <SkillImportView preview={item.preview} />;
    case "environment": return <EnvironmentEditor payload={payload} item={item} write={write} />;
    default: return <p className="text-muted-foreground text-2sm">{simpleSentence(item)}</p>;
  }
}

/** 没有字段可编辑的条目（启停、删除）只说一句会发生什么。 */
function simpleSentence(item: ProposalItem): string {
  const scope = scopeLabel(item.scope);
  return `应用后会${itemActionLabel(item)}${itemTypeLabel(item)}「${item.target}」${scope ? `（${scope}）` : ""}。`;
}

/** 条目引用到的密钥槽（MCP 的 `${变量}`），就地填写，与对话卡里的同一份。 */
function ItemSecrets({ sessionId, toolCallId, slots }: { sessionId: number; toolCallId: string; slots: SecretSlot[] }) {
  if (slots.length === 0) return null;
  return (
    <div className="border-border/60 flex flex-col gap-4 rounded-lg border p-3">
      {slots.map((slot) => (
        <div key={slot.id} className="flex flex-col gap-1">
          <p className="text-muted-foreground text-xs"><code className="font-mono">{"${"}{slot.variable}{"}"}</code> 来自这个密钥槽</p>
          <SecretSlotField sessionId={sessionId} toolCallId={toolCallId} slot={slot} />
        </div>
      ))}
    </div>
  );
}

/**
 * MCP 服务：配置页同一份字段。表单状态（含正在敲的参数文本、名称为空的新行）留在组件里，每次改动把规范配置写回 payload；
 * 切走再回来时从 payload 重建，半截的空行不保留。「测试连接」是草稿测试，不写入配置，用测试控制器单独的键。
 */
function McpServerEditor({ sessionId, toolCallId, proposal, item, payload, workspaceId, write }: EditorProps & { payload: Record<string, unknown>; write: (next: Record<string, unknown>) => void }) {
  const config = payload.config as MCPServerConfiguration;
  const [draft, setDraft] = useState<ServerDraft>(() => toDraft(config));
  const { controller, states } = useMCPServerTests(item.scope === "workspace" ? workspaceId : null);
  const testKey = `proposal:${sessionId}:${toolCallId}:${item.id}`;
  const testState = states[testKey];
  useEffect(() => () => controller.clear(testKey), [controller, testKey]);
  const change = (update: (current: ServerDraft) => ServerDraft) => {
    const next = update(draft);
    setDraft(next);
    write({ ...payload, config: fromDraft(next) });
  };
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <MCPServerFields draft={draft} onDraftChange={change} nameLocked />
      <ItemSecrets sessionId={sessionId} toolCallId={toolCallId} slots={slotsOf(item, proposal.secrets)} />
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={isTestInProgress(testState)} onClick={() => void controller.test(testKey, fromDraft(draft))}>
            {testState?.phase === "testing" ? <Loader2Icon className="animate-spin" /> : <WrenchIcon />}测试连接
          </Button>
          <span className="text-muted-foreground text-xs">草稿测试，不会写入配置；还没应用的密钥按已有的值测</span>
        </div>
        <MCPServerStatusLine status={null} testState={testState}
          onAuthorize={() => void controller.authorize(testKey, fromDraft(draft))} onCancel={() => controller.cancel(testKey)} />
      </div>
    </div>
  );
}

const AGENT_FIELDS = ["agent_id", "role", "description", "system_prompt", "allowed_tool_groups", "max_steps", "model_config_id"] as const;

/**
 * 子 Agent：配置页同一份表单（`AgentConfigurationForm`），编辑会话只当表单状态用、不保存；按「已保存」建会话，
 * 于是 Agent ID 与作用域锁定（身份在提议时定下，改名会被后端拒绝）。只把用户真改过的字段写回 payload：
 * payload 里 `allowed_tool_groups` / `max_steps` 为 null 表示沿用默认，表单会补上默认值，原样写回会把「沿用」变成具体值。
 * 模型参数不在提议契约里，表单里那一块改了也不会应用。
 */
function AgentEditor({ item, payload, write }: EditorProps & { payload: Record<string, unknown>; write: (next: Record<string, unknown>) => void }) {
  const toolGroups = useQuery(toolGroupsQueryOptions());
  const [session] = useState(() => createAgentEditorSession({ initial: payload as Partial<AgentConfigurationInput>, saved: { revision: null }, scope: item.scope ?? "workspace" }));
  useEffect(() => {
    const initial = session.store.getState().form;
    return session.store.subscribe(({ form }) => {
      const next = { ...payload };
      for (const field of AGENT_FIELDS) {
        if (sameJson(form[field], initial[field])) continue;
        next[field] = field === "max_steps" ? positiveInteger(form.max_steps) ?? payload.max_steps ?? null : form[field];
      }
      write(next);
    });
    // payload 只取挂载时那一份作基准：之后的改动都由这次订阅写回（会话随挂载创建，effect 只跑一次）。
  }, [session]);
  if (toolGroups.isError) return <ErrorState message={userErrorMessage(toolGroups.error, "工具组读取失败")} onRetry={() => void toolGroups.refetch()} />;
  if (!toolGroups.data) return <LoadingState label="正在读取工具组…" />;
  return <AgentConfigurationForm session={session} toolGroups={toolGroups.data.groups} />;
}

function SkillImportView({ preview }: { preview: Record<string, unknown> }) {
  const files = Array.isArray(preview.files) ? preview.files.filter((file): file is string => typeof file === "string") : [];
  const conflict = preview.conflict === "replace" ? "会替换 cosir 里的同名 Skill" : preview.conflict === "override" ? "会覆盖 .agents 里的同名 Skill" : null;
  return (
    <div className="flex min-w-0 flex-col gap-3 text-2sm">
      {str(preview.description) && <p className="text-foreground">{str(preview.description)}</p>}
      {conflict && <p className="text-warning text-xs">{conflict}</p>}
      <div className="flex flex-col gap-1">
        <span className="text-muted-foreground text-xs">导入 {files.length} 个文件</span>
        <ul aria-label="Skill 文件" className="border-border/60 max-h-72 overflow-y-auto rounded-lg border px-3 py-2 font-mono text-xs">
          {files.map((file) => <li key={file} className="truncate">{file}</li>)}
        </ul>
      </div>
    </div>
  );
}

/** 环境字段：一个值，改过的输入框高亮（与原值不同）。 */
function EnvironmentEditor({ payload, item, write }: { payload: Record<string, unknown>; item: ProposalItem; write: (next: Record<string, unknown>) => void }) {
  const before = typeof item.preview.before === "string" ? item.preview.before : null;
  const changed = payload.after !== item.payload.after;
  return (
    <label className="flex max-w-md flex-col gap-1.5 text-sm">
      <span className="text-muted-foreground">{str(item.preview.label) || str(payload.key)}</span>
      <Input value={str(payload.after)} onChange={(event) => write({ ...payload, after: event.target.value })} className={cn(changed && "border-info")} />
      <span className="text-muted-foreground text-xs">原值：{before === null || before === "" ? "未设置" : before}</span>
    </label>
  );
}

/** 改过的字段（顶层键，MCP 服务看 `config` 里的键）：只给人看改了哪些，不含值。 */
function changedFields(original: Record<string, unknown>, current: Record<string, unknown>): string[] {
  const nested = (value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
  const fields: string[] = [];
  for (const key of new Set([...Object.keys(original), ...Object.keys(current)])) {
    if (sameJson(original[key], current[key])) continue;
    const before = nested(original[key]);
    const after = nested(current[key]);
    if (key === "config" && before && after) fields.push(...changedFields(before, after));
    else fields.push(key);
  }
  return fields;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function positiveInteger(text: unknown): number | null {
  const value = Number(String(text).trim());
  return String(text).trim() !== "" && Number.isInteger(value) && value > 0 ? value : null;
}
