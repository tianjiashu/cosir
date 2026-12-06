import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { InfoIcon, Loader2Icon, SaveIcon, TriangleAlertIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import { Alert } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ErrorState, LoadingState } from "@/components/ui/state-panel";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { getTerminalSandboxGrants, type TerminalSandboxGrants, updateTerminalSandboxGrants } from "@/lib/api/terminal-sandbox-grants";
import { userErrorMessage } from "@/lib/errors/user-error-message";
import { useFieldEdits } from "@/lib/form/use-field-edits";
import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";
import { queryKeys } from "@/lib/query/query-keys";
import { type SandboxCapability, useSandboxCapability } from "@/lib/terminal/sandbox-capability";
import { useUnsavedChanges } from "@/lib/unsaved-changes";

/** 表单里列表按行编辑：一行一条，保存时去掉空行与首尾空白。 */
type GrantsForm = { mach_services: string; unix_sockets: string; localhost: boolean; apple_events: boolean };

function toForm(grants: TerminalSandboxGrants): GrantsForm {
  return { ...grants, mach_services: grants.mach_services.join("\n"), unix_sockets: grants.unix_sockets.join("\n") };
}

function lines(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter(Boolean);
}

function toChanges(changes: Partial<GrantsForm>): Partial<TerminalSandboxGrants> {
  const { mach_services, unix_sockets, ...flags } = changes;
  return {
    ...flags,
    ...(mach_services === undefined ? {} : { mach_services: lines(mach_services) }),
    ...(unix_sockets === undefined ? {} : { unix_sockets: lines(unix_sockets) }),
  };
}

/**
 * 系统配置的「终端沙箱」标签：请求批准模式下不经批准就放行的本机通信目标。
 * 标签只在平台落实得了放行时出现（`SandboxCapability.grants_enforceable`）；直接打开网址时其余电脑只给一句说明。
 * 放行只是配置文件，编辑不依赖沙箱探测：沙箱不可用或这次没探出结论时照常可改，顶部说明一句（没结论时可重试）。
 */
export function TerminalSandboxGrantsPanel() {
  const { capability, error, retry } = useSandboxCapability();
  if (capability === null) {
    return error ? <ErrorState className="my-10" message={error} onRetry={retry} retryLabel="重新检查" /> : <LoadingState label="正在检查终端沙箱…" />;
  }
  if (!capability.grants_enforceable) {
    return <p className="text-muted-foreground my-10 text-center text-sm">这台电脑上没有可配置的终端沙箱放行。</p>;
  }
  return <GrantsPanel notice={<SandboxNotice capability={capability} onRetry={retry} />} />;
}

/** 沙箱此刻不能用时说明放行暂不生效：确定不支持只说原因，没探出结论给重试。 */
function SandboxNotice({ capability, onRetry }: { capability: SandboxCapability; onRetry: () => void }) {
  if (capability.status === "supported") return null;
  if (capability.status === "unsupported") {
    return <Alert tone="warning" title="本机终端沙箱不可用，放行暂不生效">{capability.reason}</Alert>;
  }
  return (
    <Alert tone="warning" title="暂时无法确认本机终端沙箱" action={<Button variant="outline" size="sm" onClick={onRetry}>重新检查</Button>}>
      {capability.reason}
    </Alert>
  );
}

function GrantsPanel({ notice }: { notice: ReactNode }) {
  // 保存成功后换 key 重新挂载编辑副本：`useFieldEdits` 的改动记录随之清空，不在后续重读时盖住外部改动。
  const [saved, setSaved] = useState(0);
  const query = useQuery({
    queryKey: queryKeys.terminalSandboxGrants(),
    queryFn: ({ signal }) => getTerminalSandboxGrants({ signal }),
  });
  if (!query.data) {
    return query.isError
      ? <ErrorState className="my-10" message={userErrorMessage(query.error, "读取终端沙箱放行失败")} onRetry={() => void query.refetch()} retryLabel="重新读取" />
      : <LoadingState label="正在读取终端沙箱放行…" />;
  }
  return <GrantsEditor key={saved} grants={query.data} notice={notice} onSaved={() => setSaved((count) => count + 1)} />;
}

function GrantsEditor({ grants, notice, onSaved }: { grants: TerminalSandboxGrants; notice: ReactNode; onSaved: () => void }) {
  const queryClient = useQueryClient();
  // 只记改过的字段：配置文件可能在外部被改，没碰过的字段跟随重读（见 use-field-edits）。
  const form = useFieldEdits(toForm(grants));
  useUnsavedChanges("终端沙箱放行", form.dirty);

  const mutation = useMutation({
    mutationFn: (changes: Partial<GrantsForm>) => updateTerminalSandboxGrants(toChanges(changes)),
    onSuccess: (result) => {
      queryClient.setQueryData(queryKeys.terminalSandboxGrants(), result);
      onSaved();
      notify.success("终端沙箱放行已保存");
    },
    onError: (error, changes) => {
      void frontendLog("ERROR", "terminal_sandbox_grants_save_failed", "保存终端沙箱放行失败", { data: { fields: Object.keys(changes) }, error });
    },
  });
  const set = <K extends keyof GrantsForm>(key: K, value: GrantsForm[K]) => {
    form.edit({ ...form.values, [key]: value });
    if (mutation.isError) mutation.reset();
  };
  const values = form.values;

  return (
    <div className="space-y-4">
      <div className="bg-background/95 border-border/70 sticky top-0 z-sticky -mx-2 flex flex-wrap items-center justify-between gap-3 border-b px-2 py-3 backdrop-blur-sm">
        <div>
          <h2 className="flex items-center gap-1.5 font-medium">
            终端沙箱
            <InfoTip label="终端沙箱说明">只在「请求批准」模式下起作用，其余目标仍要逐条批准。只在本机生效，Agent 不能修改。</InfoTip>
          </h2>
          <p className="text-muted-foreground mt-1 text-xs">这些本机目标在沙箱里直接放行，不用每次批准。</p>
        </div>
        <Button onClick={() => mutation.mutate(form.changes)} disabled={mutation.isPending || !form.dirty}>
          {mutation.isPending ? <Loader2Icon className="animate-spin" /> : <SaveIcon />}保存放行
        </Button>
      </div>
      {notice}
      {mutation.isError && <Alert tone="destructive">{userErrorMessage(mutation.error, "保存终端沙箱放行失败")}</Alert>}
      <fieldset disabled={mutation.isPending} className="m-0 min-w-0 space-y-6 border-0 p-0">
        <GrantField
          label="Mach 服务"
          hint="与本机 App 通信的服务名，一行一个"
          details={<>以 <code>*</code> 结尾表示前缀，如 <code>com.citrolabs.*</code>（ego lite）；<code>com.apple.</code> 开头的系统服务只能写全名。</>}
        >
          <Textarea aria-label="Mach 服务" className="font-mono text-xs" value={values.mach_services} onChange={(event) => set("mach_services", event.target.value)} placeholder="com.citrolabs.*" spellCheck={false} />
        </GrantField>
        <GrantField
          label="Unix socket"
          hint="一行一个绝对路径，可用变量开头"
          details={<>如 <code>{"${SSH_AUTH_SOCK}"}</code>：每次登录都会变，命令启动时展开。</>}
          warning={lines(values.unix_sockets).some((path) => path.endsWith("docker.sock")) ? "docker 的 socket 等于整台机器的权限。" : undefined}
        >
          <Textarea aria-label="Unix socket" className="font-mono text-xs" value={values.unix_sockets} onChange={(event) => set("unix_sockets", event.target.value)} placeholder="${SSH_AUTH_SOCK}" spellCheck={false} />
        </GrantField>
        <SwitchField
          label="本机网络（localhost）"
          hint="监听与连接本机端口，外网仍关闭"
          warning="本机上不鉴权的服务（数据库、浏览器调试端口）都能被访问到。"
          checked={values.localhost}
          onToggle={() => set("localhost", !values.localhost)}
        />
        <SwitchField
          label="Apple Events 与打开 App"
          hint="允许 osascript、open 驱动或打开其他 App"
          warning="被驱动的 App 不在沙箱里，等于交出隔离；第一次使用时 macOS 会请你授权自动化。"
          checked={values.apple_events}
          onToggle={() => set("apple_events", !values.apple_events)}
        />
      </fieldset>
    </div>
  );
}

/**
 * 每项只常显一句「这是什么」；写法细则收进 ⓘ，风险只在放行生效时（开关打开、填了对应目标）出现——
 * 用户做决定的那一刻才提醒，常显的警示会被看麻木。
 */
function GrantField({ label, hint, details, warning, children }: { label: string; hint: string; details: ReactNode; warning?: string; children: ReactNode }) {
  return (
    <div className="space-y-1.5">
      <div>
        <div className="flex items-center gap-1.5 text-sm font-medium">{label}<InfoTip label={`${label}写法`}>{details}</InfoTip></div>
        <p className="text-muted-foreground text-xs">{hint}</p>
      </div>
      {children}
      {warning && <RiskNote>{warning}</RiskNote>}
    </div>
  );
}

function SwitchField({ label, hint, warning, checked, onToggle }: { label: string; hint: string; warning: string; checked: boolean; onToggle: () => void }) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-sm font-medium">{label}</div>
          <p className="text-muted-foreground text-xs">{hint}</p>
        </div>
        <Switch checked={checked} aria-label={label} onClick={onToggle} />
      </div>
      {checked && <RiskNote>{warning}</RiskNote>}
    </div>
  );
}

function RiskNote({ children }: { children: ReactNode }) {
  return <p className="text-warning flex items-start gap-1.5 text-xs"><TriangleAlertIcon className="mt-px size-3.5 shrink-0" />{children}</p>;
}

function InfoTip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger aria-label={label} className="text-muted-foreground hover:text-foreground focus-ring rounded-sm">
        <InfoIcon className="size-3.5" />
      </TooltipTrigger>
      <TooltipContent className="max-w-xs"><span>{children}</span></TooltipContent>
    </Tooltip>
  );
}
