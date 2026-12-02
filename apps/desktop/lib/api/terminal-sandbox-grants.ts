import { requestJson, sendJson, type RequestOptions } from "@/lib/http/client";

/**
 * 终端沙箱放行（系统级配置）：请求批准模式下，命令不经批准就能和这些本机目标通信。
 * 取值规则（服务名、通配范围、socket 路径）只在后端校验，被拒以 400 返回。
 */
export type TerminalSandboxGrants = {
  /** Mach 服务全名，或以 `*` 结尾的前缀。 */
  mach_services: string[];
  /** 绝对路径，或以 `${变量}` 开头（命令启动时展开）。 */
  unix_sockets: string[];
  localhost: boolean;
  apple_events: boolean;
};

export function getTerminalSandboxGrants(options?: RequestOptions): Promise<TerminalSandboxGrants> {
  return requestJson("/configuration/terminal-sandbox-grants", options);
}

/** 只提交改过的字段，后端在文件锁内基于最新文件合并。 */
export function updateTerminalSandboxGrants(changes: Partial<TerminalSandboxGrants>): Promise<TerminalSandboxGrants> {
  return sendJson("/configuration/terminal-sandbox-grants", "PATCH", changes);
}
