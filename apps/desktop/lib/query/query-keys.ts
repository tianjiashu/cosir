/**
 * 查询键的唯一定义处。
 *
 * 按资源分层（数组前缀即失效范围）：mutation 成功后用最小的前缀失效相关查询，
 * 例如保存工作区级 Agent 只失效 `agents(workspaceId)`，而 `all` 用于后端换代后全部重拉。
 * 新增查询必须在这里登记键，禁止在组件里手写字符串数组。
 */
import type { FileScope } from "@/lib/files/file-scope";

export const queryKeys = {
  all: ["cosir"] as const,
  files: (id: number) => ["cosir", "files", id] as const,
  /** 文件浏览器的隐藏规则：系统级、与来源无关的一份（`lib/files/file-visibility`）。 */
  browserVisibility: () => ["cosir", "file-browser", "visibility"] as const,
  /** 本机文件（工作区外）的查询范围；工作区文件的范围是 `files(id)`。两者经 `FileScope.queryKey` 取用。 */
  localFiles: () => ["cosir", "local-files"] as const,
  localEntry: (path: string) => ["cosir", "local-files", "entry", path] as const,
  /**
   * 树根 `root` 下一个目录的内容（成环按树根判定，换根即换一份缓存）；`revision` 是隐藏规则的版本（系统级一份，
   * 两种来源共用）。
   */
  fileDirectory: (scope: FileScope, root: string, path: string, revision: string) =>
    [...scope.queryKey, "directory", root, path, revision] as const,
  fileInfo: (scope: FileScope, path: string) => [...scope.queryKey, "info", path] as const,
  fileText: (scope: FileScope, path: string, version: string, encoding: string, offset: number, tail: boolean, before?: number) => [...scope.queryKey, "text", path, version, encoding, offset, tail, before] as const,
  agents: (workspaceId: number | null) => ["cosir", "agents", workspaceId ?? "system"] as const,
  instruction: (kind: "global" | "main-agent-prompt" | "workspace", workspaceId?: number) =>
    ["cosir", "instruction", kind, workspaceId ?? null] as const,
  environment: () => ["cosir", "environment"] as const,
  terminalSandboxGrants: () => ["cosir", "terminal-sandbox-grants"] as const,
  terminalShells: () => ["cosir", "terminal-shells"] as const,
  workspaceFileIgnore: (workspaceId: number) => ["cosir", "workspace-file-ignore", workspaceId] as const,
  // Skill / MCP：工作区列表含继承来的系统级条目，所以系统级写入后要按前缀失效全部作用域
  // （`skillsAll` / `mcpServersAll`），工作区写入只失效该工作区。
  mcpServersAll: ["cosir", "mcp-servers"] as const,
  mcpServers: (workspaceId: number | null) => ["cosir", "mcp-servers", workspaceId ?? "system"] as const,
  skillsAll: ["cosir", "skills"] as const,
  skills: (workspaceId: number | null) => ["cosir", "skills", workspaceId ?? "system"] as const,
  skill: (workspaceId: number | null, name: string) => ["cosir", "skills", workspaceId ?? "system", "document", name] as const,
  skillFile: (workspaceId: number | null, name: string, path: string) =>
    ["cosir", "skills", workspaceId ?? "system", "document", name, "file", path] as const,
  // 分组目录挂在同一作用域的 Skill 前缀下：任何 Skill 写入失效前缀时一并重拉。
  skillCatalog: (workspaceId: number | null) => ["cosir", "skills", workspaceId ?? "system", "catalog"] as const,
  toolGroups: () => ["cosir", "tool-groups"] as const,
  modelConnections: () => ["cosir", "model-connections"] as const,
  sessionObservation: (query: unknown) => ["cosir", "session-observation", query] as const,
};
