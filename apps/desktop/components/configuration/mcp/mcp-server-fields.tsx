import { PlusIcon, Trash2Icon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import type { MCPTransport } from "@/lib/api/extensions";
import { argsEditableAsLines, withArgsText, type KeyValueRow, type ServerDraft } from "@/lib/mcp/server-draft";
import { MCP_TRANSPORT_LABELS } from "@/lib/mcp/transport-labels";

/**
 * 一个 MCP 服务的表单字段（名称、传输方式、命令与参数、环境变量或地址、请求头、OAuth、启用），受控：草稿归调用方。
 * 配置页的编辑弹窗与工作台「配置变更」里的 MCP 条目共用这一份，所以两处的字段、校验提示与按行编辑参数的规则一致。
 * `nameLocked`：名称是身份时不可改（配置提议里改名会被后端拒绝，见 `ProposalItem.identity`）。
 */
export function MCPServerFields({ draft, onDraftChange, nameLocked = false }: {
  draft: ServerDraft;
  onDraftChange: (change: (current: ServerDraft) => ServerDraft) => void;
  nameLocked?: boolean;
}) {
  const update = (patch: Partial<ServerDraft>) => onDraftChange((current) => ({ ...current, ...patch }));
  // 文本框里敲出的参数不会含空串或换行（见 withArgsText），所以只读只来自载入的配置（打开时或从 JSON 切回）。
  const argsLines = argsEditableAsLines(draft.args);
  return (
    <>
      <label className="block space-y-1.5 text-sm">
        <span>服务名称</span>
        <Input required value={draft.name} disabled={nameLocked} onChange={(event) => update({ name: event.target.value })} />
      </label>
      <label className="block space-y-1.5 text-sm">
        <span>传输方式</span>
        <NativeSelect value={draft.transport} onChange={(event) => update({ transport: event.target.value as MCPTransport })}>
          <option value="stdio">{MCP_TRANSPORT_LABELS.stdio}（本机进程）</option>
          <option value="sse">{MCP_TRANSPORT_LABELS.sse}</option>
          <option value="streamable_http">{MCP_TRANSPORT_LABELS.streamable_http}</option>
        </NativeSelect>
      </label>
      {draft.transport === "stdio" ? (
        <>
          <label className="block space-y-1.5 text-sm">
            <span>启动命令</span>
            <Input required value={draft.command} onChange={(event) => update({ command: event.target.value })} placeholder="例如：uvx" />
          </label>
          <label className="block space-y-1.5 text-sm">
            <span>命令参数</span>
            <Textarea value={draft.argsText} readOnly={!argsLines} onChange={(event) => onDraftChange((current) => withArgsText(current, event.target.value))} placeholder="每行一个参数" className="min-h-20 font-mono text-xs" />
            {!argsLines && <span className="text-muted-foreground block text-xs">参数里有空值或换行，按行编辑会改变它们，请切到 JSON 编辑。</span>}
          </label>
          <KeyValueRows label="环境变量" itemLabel="环境变量" addLabel="添加变量" rows={draft.envRows} onChange={(envRows) => update({ envRows })} />
        </>
      ) : (
        <>
          <label className="block space-y-1.5 text-sm">
            <span>HTTP endpoint</span>
            <Input required inputMode="url" value={draft.url} onChange={(event) => update({ url: event.target.value })} placeholder="https://example.com/mcp" />
            <span className="text-muted-foreground block text-xs">密钥等值可写成 {"${变量名}"} 或 {"${变量名:-默认值}"}，从本机环境读取。</span>
          </label>
          <KeyValueRows label="HTTP headers（可选）" itemLabel="HTTP header" addLabel="添加 header" rows={draft.headerRows} onChange={(headerRows) => update({ headerRows })} />
          <OAuthFields draft={draft} onChange={update} />
        </>
      )}
      <label className="flex items-center justify-between rounded-lg border px-3 py-2.5 text-sm">
        <span>启用此服务</span>
        <Switch checked={draft.enabled} aria-label="启用此服务" onClick={() => update({ enabled: !draft.enabled })} />
      </label>
    </>
  );
}

/** 环境变量与 HTTP 请求头共用的一组「名称 · 值」行；值按密码框显示，常是密钥。 */
function KeyValueRows({ label, itemLabel, addLabel, rows, onChange }: {
  label: string;
  itemLabel: string;
  addLabel: string;
  rows: KeyValueRow[];
  onChange: (rows: KeyValueRow[]) => void;
}) {
  const set = (index: number, patch: Partial<KeyValueRow>) => onChange(rows.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <span className="text-sm">{label}</span>
        <Button type="button" variant="ghost" size="sm" onClick={() => onChange([...rows, { name: "", value: "" }])}><PlusIcon />{addLabel}</Button>
      </div>
      {rows.map((row, index) => (
        <div key={index} className="grid gap-2 sm:grid-cols-[1fr_1.5fr_auto]">
          <Input aria-label={`${itemLabel} 名称`} value={row.name} placeholder="名称" onChange={(event) => set(index, { name: event.target.value })} />
          <Input aria-label={`${itemLabel} 值`} type="password" value={row.value} placeholder="值" onChange={(event) => set(index, { value: event.target.value })} />
          <Button type="button" variant="ghost" size="icon" aria-label={`移除 ${itemLabel}`} onClick={() => onChange(rows.filter((_, rowIndex) => rowIndex !== index))}><Trash2Icon /></Button>
        </div>
      ))}
    </div>
  );
}

/** 远程服务的可选 OAuth；Client ID、回调端口或 scope 已填写时默认展开（有 secret 必有 Client ID）。 */
function OAuthFields({ draft, onChange }: { draft: ServerDraft; onChange: (patch: Partial<ServerDraft>) => void }) {
  return (
    <details className="rounded-lg border px-3 py-2" open={Boolean(draft.oauthClientId || draft.oauthCallbackPort || draft.oauthScope)}>
      <summary className="cursor-pointer text-sm">OAuth（可选）</summary>
      <p className="text-muted-foreground mt-2 text-xs">服务需要登录时，点「登录授权」在浏览器里完成授权（测试连接不会打开浏览器），一般无需填写。服务不支持自动注册（如 GitHub）时，填写预先注册的 Client ID，并在服务方把回调地址登记为 http://127.0.0.1:&lt;回调端口&gt;/callback；请求头已带 Authorization 时不走 OAuth。</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1.5 text-sm"><span>Client ID</span><Input value={draft.oauthClientId} onChange={(event) => onChange({ oauthClientId: event.target.value })} /></label>
        <label className="block space-y-1.5 text-sm"><span>Client Secret</span><Input value={draft.oauthClientSecret} placeholder="${变量名}" onChange={(event) => onChange({ oauthClientSecret: event.target.value })} /></label>
        <label className="block space-y-1.5 text-sm"><span>回调端口</span><Input inputMode="numeric" value={draft.oauthCallbackPort} placeholder="随机" onChange={(event) => onChange({ oauthCallbackPort: event.target.value })} /></label>
        <label className="block space-y-1.5 text-sm"><span>Scope</span><Input value={draft.oauthScope} placeholder="服务未声明时使用" onChange={(event) => onChange({ oauthScope: event.target.value })} /></label>
      </div>
    </details>
  );
}
