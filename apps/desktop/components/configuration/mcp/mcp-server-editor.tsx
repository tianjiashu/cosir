import { useState } from "react";
import { Loader2Icon, WrenchIcon } from "lucide-react";

import { MCPServerFields } from "@/components/configuration/mcp/mcp-server-fields";
import { MCPServerStatusLine } from "@/components/configuration/mcp/mcp-server-status";
import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Textarea } from "@/components/ui/textarea";
import type { MCPServerConfiguration } from "@/lib/api/extensions";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { formatMcpServerJson, parseMcpServerJson, validateMcpServerConfiguration } from "@/lib/mcp/server-config-json";
import { emptyDraft, fromDraft, toDraft, type ServerDraft } from "@/lib/mcp/server-draft";
import { isTestInProgress, type ServerTestState } from "@/lib/mcp/server-test-controller";
import { confirmDiscardUnsaved, useUnsavedChanges } from "@/lib/unsaved-changes";

const EDITOR_MODE_OPTIONS = [
  { value: "form", label: "表单" },
  { value: "json", label: "JSON" },
] as const;


/**
 * 添加或编辑一个 MCP 服务的弹窗：表单与 JSON 两种编辑方式、可选 OAuth、草稿的连接测试与登录授权。
 *
 * 每次打开由父级换 key 重新挂载，初值从 `server`（新增时为空）来，不在打开时手动重置一堆状态。
 * 草稿只在本组件里：保存交给 `onSave`（父级拼整表并提交），失败的原因留在弹窗里；未保存的改动以规范 JSON
 * 比较，关闭前确认。草稿的测试进展用父级测试控制器里单独的一个键（`testState`），与同名的已保存服务互不覆盖。
 *
 * 测试结果只对应测过的那份内容：弹窗记下发起测试或授权时的规范 JSON，当前内容与它不同（改了任何一处，
 * 包括增删行、开关、切换编辑方式后改动）时不显示上一次的结论，改回原样又显示。进行中的测试与授权照常显示、
 * 可以取消。不靠「改动了」事件通知清除，所以新增编辑方式不会漏掉。
 */
export function MCPServerEditor({ server, saving, testState, onTest, onAuthorize, onCancelAuthorization, onSave, onClose }: {
  server: MCPServerConfiguration | null;
  saving: boolean;
  testState: ServerTestState | undefined;
  onTest: (config: MCPServerConfiguration) => void;
  onAuthorize: (config: MCPServerConfiguration) => void;
  onCancelAuthorization: () => void;
  /** 保存这一份配置；失败时抛出，弹窗显示原因并保持打开。 */
  onSave: (config: MCPServerConfiguration) => Promise<void>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<ServerDraft>(() => (server ? toDraft(server) : emptyDraft()));
  const [initialJson] = useState(() => formatMcpServerJson(fromDraft(draft)));
  const [editorMode, setEditorMode] = useState<"form" | "json">("form");
  const [jsonDraft, setJsonDraft] = useState(initialJson);
  const [formError, setFormError] = useState<string | null>(null);

  // 最近一次测试或授权发起时的规范 JSON。
  const [testedJson, setTestedJson] = useState<string | null>(null);

  const currentJson = editorMode === "json" ? jsonDraft : formatMcpServerJson(fromDraft(draft));
  const currentNormalized = normalizedJson(editorMode, currentJson);
  // 按规范 JSON 比较：只调整格式不算改动；写坏的 JSON（null）算改动。
  useUnsavedChanges("MCP 服务编辑", currentNormalized !== initialJson);
  const shownState = testState?.phase === "done" && testedJson !== currentNormalized ? undefined : testState;
  const result = shownState?.phase === "done" ? shownState.result : null;
  const inProgress = isTestInProgress(testState);

  /** 读出当前草稿并校验必填项；不合法时把原因写进弹窗、返回 null。 */
  function readDraft(): MCPServerConfiguration | null {
    try {
      const config = editorMode === "json" ? parseMcpServerJson(jsonDraft) : fromDraft(draft);
      validateMcpServerConfiguration(config);
      setFormError(null);
      return config;
    } catch (error) {
      setFormError(userErrorMessage(error, "MCP 配置无效"));
      return null;
    }
  }

  /** 以当前草稿发起测试或授权，并记下测的是哪份内容。 */
  function runWithDraft(run: (config: MCPServerConfiguration) => void) {
    const config = readDraft();
    if (!config) return;
    setTestedJson(formatMcpServerJson(config));
    run(config);
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const config = readDraft();
    if (!config) return;
    try {
      await onSave(config);
    } catch (error) {
      setFormError(userErrorMessage(error, "保存 MCP 配置失败"));
    }
  }

  async function close() {
    if (await confirmDiscardUnsaved()) onClose();
  }

  function selectEditorMode(nextMode: "form" | "json") {
    if (nextMode === editorMode) return;
    setFormError(null);
    if (nextMode === "json") {
      setJsonDraft(formatMcpServerJson(fromDraft(draft)));
      setEditorMode("json");
      return;
    }
    try {
      setDraft(toDraft(parseMcpServerJson(jsonDraft)));
      setEditorMode("form");
    } catch (error) {
      setFormError(userErrorMessage(error, "MCP 配置无效"));
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open) void close(); }}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{server ? "编辑 MCP 服务" : "添加 MCP 服务"}</DialogTitle>
        </DialogHeader>
        <form onSubmit={save} className="space-y-4">
          {/* 保存期间只读：草稿只在本组件里，成功回执即关闭弹窗，等待期间的输入没有去处。 */}
          <fieldset disabled={saving} className="m-0 min-w-0 space-y-4 border-0 p-0">
            <div className="flex justify-end">
              <SegmentedControl aria-label="配置编辑模式" value={editorMode} options={EDITOR_MODE_OPTIONS} onValueChange={selectEditorMode} className="w-36" />
            </div>
            {editorMode === "json" ? (
              <Textarea
                aria-label="MCP JSON 配置"
                value={jsonDraft}
                onChange={(event) => setJsonDraft(event.target.value)}
                className="min-h-72 font-mono text-xs"
                spellCheck={false}
              />
            ) : (
              <MCPServerFields draft={draft} onDraftChange={setDraft} />
            )}
          </fieldset>
          {formError && <Alert tone="destructive">{formError}</Alert>}
          <MCPServerStatusLine
            status={null}
            testState={shownState}
            onAuthorize={() => runWithDraft(onAuthorize)}
            onCancel={onCancelAuthorization}
          />
          {result?.success && !result.agent_available && <p className="text-muted-foreground text-xs">保存后 Agent 即可使用此服务。</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => runWithDraft(onTest)} disabled={inProgress || saving}>
              {testState?.phase === "testing" ? <Loader2Icon className="animate-spin" /> : <WrenchIcon />}测试连接
            </Button>
            <Button type="submit" disabled={saving}>{saving && <Loader2Icon className="animate-spin" />}保存服务</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** 当前内容的规范 JSON（判定改动、与测过的内容比较都用它）；JSON 方式下写坏了为 null，不对应任何测过的内容。 */
function normalizedJson(editorMode: "form" | "json", currentJson: string): string | null {
  if (editorMode === "form") return currentJson;
  try {
    return formatMcpServerJson(parseMcpServerJson(currentJson));
  } catch {
    return null;
  }
}
