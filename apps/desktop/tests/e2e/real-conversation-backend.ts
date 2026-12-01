import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, request as playwrightRequest, type APIRequestContext, type Page } from "@playwright/test";

import { API_ORIGIN, REAL_BACKEND_ORIGIN, REAL_BACKEND_PORT } from "./e2e-env";

/**
 * 对话链路的真实集成夹具：用生产入口（`python -m app`，完整 lifespan、actor、ReAct、SQLite、工具注册表）拉起后端，
 * 数据根在系统临时目录（`CODING_AGENT_DATA_DIR`），不碰用户数据；模型是本进程里的 OpenAI 协议接口
 * （`ScriptedModel`），后端经 OpenAI SDK 真实走 HTTP 调它。页面照常连 Vite，`route` 把发往内存测试服务的请求
 * 全部改写到这里并带上本机身份，对应生产里宿主网络钩子的注入。
 *
 * 与 `workspace-files-backend.ts` 共用每个 worker 的真实后端端口：用到它们的文件各自 beforeAll 拉起、afterAll 停掉，
 * 同一 worker 内串行。
 */

export type ChatMessage = { role: string; content?: unknown; tool_calls?: unknown[] };
export type ModelRequest = { messages: ChatMessage[]; tools: { function: { name: string } }[]; stream: boolean };
/** `hold`：回应前先等它（让某个会话停在模型里，用例在这期间操作）。`fail`：以这个 HTTP 状态码拒绝，让 Run 落到失败。 */
export type ModelTurn = { content?: string; toolCall?: { name: string; args: Record<string, unknown> }; hold?: Promise<void>; fail?: number };
/** 按请求决定这一步回什么；`input` 是本回合的输入（最后一条不是系统通知的 user 消息），`toolResults` 是它之后的工具结果数。 */
export type ModelScript = (request: { input: string; toolResults: number; tools: Set<string>; raw: ModelRequest }) => ModelTurn;

/** 子 Agent 配置文件的最小形状（后端 `parse_agent_profile_document` 的必填字段）。 */
export type ChildAgent = { agent_id: string; role: string; description: string; system_prompt: string; allowed_tools: string[] };

export function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((part) => (part as { text?: string }).text ?? "").join("");
  return "";
}

/** Node 内置的 SQLite（只读查隔离数据根）；本仓 `@types/node` 还没有它的声明，只写用到的那一点。 */
type SqliteDatabase = { prepare(sql: string): { all(...params: unknown[]): unknown[] }; close(): void };
const { DatabaseSync } = (process as unknown as { getBuiltinModule(id: string): unknown }).getBuiltinModule("node:sqlite") as {
  DatabaseSync: new (file: string, options: { readOnly: boolean }) => SqliteDatabase;
};

/** 本仓 `cargo build` 的 Terminal Worker 调试产物（与后端测试的 `terminal_worker_path` 同一份）。 */
const TERMINAL_WORKER = path.resolve(process.cwd(), "../../target/debug", process.platform === "win32" ? "terminal-worker.exe" : "terminal-worker");

/** 会话观测接口给出的一个 Run（`ObservedRunResponse`）。 */
export type ObservedRunFact = { status: string; opened_by: string; end_reason: string | null; changes: { status: string; previous_status: string | null }[] };

/** 后端的 OpenAI 协议模型：流式请求按脚本回正文或一次工具调用，非流式（会话标题支线）回固定 JSON。 */
class ScriptedModel {
  private server: Server | undefined;
  private calls = 0;
  readonly requests: ModelRequest[] = [];

  constructor(private readonly script: ModelScript) {}

  async start(): Promise<string> {
    const server = createServer((req, res) => void this.handle(req, res));
    this.server = server;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  }

  async stop(): Promise<void> {
    const server = this.server;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as ModelRequest & { model: string };
    this.requests.push(body);
    if (!body.stream) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "title", object: "chat.completion", created: 0, model: body.model,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({ title: "侧线问题排查" }) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    const messages = body.messages;
    const inputIndex = messages.findLastIndex((m) => m.role === "user" && !messageText(m).trimStart().startsWith("<system_notice"));
    const turn = this.script({
      input: inputIndex >= 0 ? messageText(messages[inputIndex]) : "",
      toolResults: messages.slice(inputIndex + 1).filter((m) => m.role === "tool").length,
      tools: new Set((body.tools ?? []).map((tool) => tool.function.name)),
      raw: body,
    });
    if (turn.hold) await turn.hold;
    if (turn.fail) {
      res.writeHead(turn.fail, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "scripted failure", type: "server_error" } }));
      return;
    }
    this.calls += 1;
    const id = `chatcmpl-${this.calls}`;
    const frame = (delta: Record<string, unknown>, finish: string | null) =>
      `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(frame({ role: "assistant", content: "" }, null));
    if (turn.content) res.write(frame({ content: turn.content }, null));
    if (turn.toolCall) {
      res.write(frame({ tool_calls: [{ index: 0, id: `call-${this.calls}`, type: "function", function: { name: turn.toolCall.name, arguments: JSON.stringify(turn.toolCall.args) } }] }, null));
    }
    res.write(frame({}, turn.toolCall ? "tool_calls" : "stop"));
    res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
    res.end("data: [DONE]\n\n");
  }
}

/** 延迟工具要先经 `tool_search` 取定义；已在请求工具列表里的直接调用。返回这一步，以及调用之后的工具结果数。 */
export function callTool(tools: Set<string>, toolResults: number, name: string, args: Record<string, unknown>, offset = 0): ModelTurn | null {
  const step = toolResults - offset;
  if (tools.has(name)) return step === 0 ? { toolCall: { name, args } } : null;
  if (step === 0) return { toolCall: { name: "tool_search", args: { query: `select:${name}` } } };
  if (step === 1) return { toolCall: { name, args } };
  return null;
}

export class RealConversationBackend {
  private server: ChildProcess | undefined;
  private model: ScriptedModel | undefined;
  private dataDir: string | undefined;
  private launchEnv: Record<string, string> = {};
  private context: APIRequestContext | undefined;
  private readonly identity = { "x-cosir-capability": randomBytes(16).toString("hex") };
  workspaceRoot = "";
  workspaceId = 0;
  output = "";

  get api(): APIRequestContext {
    if (!this.context) throw new Error("真实后端尚未启动");
    return this.context;
  }

  get modelRequests(): ModelRequest[] {
    return this.model?.requests ?? [];
  }

  /**
   * `supportsImage` 声明模型能看图：工具产出的图片才会进模型请求（否则由 observe 换成一句说明）。
   * `childAgents` 写进系统级 `.cosir/agents/<agent_id>.json`（子 Agent 配置，可被 `delegate_task` 委派）。
   * `env` 追加给后端进程（如 `AGENT_MAX_DERIVATION_DEPTH`、`MAIN_AGENT_MAX_STEPS`）；`logLevel` 默认 warning，
   * 断言调度日志（`session_auto_run_held` 等）时设 info。本仓构建过 Terminal Worker（`target/debug/terminal-worker`）
   * 就交给后端，`execute_terminal` 真跑命令；没构建时 `hasTerminalWorker` 为假，依赖它的用例自行跳过。
   */
  async start(
    script: ModelScript,
    { supportsImage = false, childAgents = [] as ChildAgent[], env = {} as Record<string, string>, logLevel = "warning" } = {},
  ): Promise<void> {
    this.model = new ScriptedModel(script);
    const baseUrl = await this.model.start();
    const dataDir = mkdtempSync(path.join(tmpdir(), "cosir-conversation-e2e-"));
    this.dataDir = dataDir;
    mkdirSync(path.join(dataDir, ".cosir", "config"), { recursive: true });
    writeFileSync(path.join(dataDir, ".cosir", "config", "models.json"), JSON.stringify({
      connections: [{ id: "scripted", name: "脚本模型", protocol: "openai", base_url: baseUrl, api_key: "test-key", models: [{ model_name: "scripted-model", context_window_k: 128, effort_levels: ["low", "high", "max"], supports_image: supportsImage }] }],
    }));
    this.workspaceRoot = path.join(dataDir, "workspace");
    mkdirSync(this.workspaceRoot);
    writeFileSync(path.join(this.workspaceRoot, "b.py"), "def side():\n    return 1\n");
    if (childAgents.length) {
      mkdirSync(path.join(dataDir, ".cosir", "agents"), { recursive: true });
      for (const agent of childAgents) writeFileSync(path.join(dataDir, ".cosir", "agents", `${agent.agent_id}.json`), JSON.stringify(agent));
    }
    this.launchEnv = { ...env, CODING_AGENT_LOG_LEVEL: logLevel };
    await this.launch();
    const workspace = await (await this.api.post("/workspaces", { data: { name: "集成工作区", root_path: this.workspaceRoot } })).json();
    this.workspaceId = workspace.workspace_id;
  }

  /** 同一个数据根重启后端：先优雅停止（stdin EOF），再按原环境拉起；数据、模型替身与工作区都保留。 */
  async restart(): Promise<void> {
    await this.stopServer();
    await this.launch();
  }

  private async launch(): Promise<void> {
    const backend = path.resolve(process.cwd(), "../backend");
    const python = path.join(backend, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
    const server = spawn(python, ["-m", "app"], {
      cwd: backend,
      env: {
        ...process.env,
        CODING_AGENT_DATA_DIR: this.dataDir,
        CODING_AGENT_PORT: String(REAL_BACKEND_PORT),
        CODING_AGENT_RELOAD: "false",
        CODING_AGENT_API_TOKEN: this.identity["x-cosir-capability"],
        // stdin 是从不写入的管道：worker 退出时由系统关闭，后端读到 EOF 自行退出（`app/parent_watch.py`）。
        CODING_AGENT_PARENT_PIPE: "stdin",
        ...(this.hasTerminalWorker ? { CODING_AGENT_TERMINAL_WORKER: TERMINAL_WORKER } : {}),
        ...this.launchEnv,
      },
      stdio: "pipe",
    });
    this.server = server;
    server.stderr?.on("data", (chunk) => { this.output += String(chunk); });
    server.stdout?.on("data", (chunk) => { this.output += String(chunk); });
    this.context ??= await playwrightRequest.newContext({ baseURL: REAL_BACKEND_ORIGIN, extraHTTPHeaders: this.identity });
    await expect.poll(async () => {
      if (server.exitCode !== null) throw new Error(`后端退出：${this.output}`);
      try {
        return (await this.api.get("/health")).ok();
      } catch {
        return false;
      }
    }, { timeout: 60_000 }).toBe(true);
  }

  get hasTerminalWorker(): boolean {
    return existsSync(TERMINAL_WORKER);
  }

  /** 会话的 Run 事实（会话观测接口，按创建顺序）：状态、结局、开启方与状态迁移。 */
  async runs(sessionId: number): Promise<ObservedRunFact[]> {
    const response = await this.api.get(`/sessions/${sessionId}/observation`);
    expect(response.ok()).toBe(true);
    return (await response.json()).runs;
  }

  /** 会话外部队列里还没并入的消息（按入队顺序），只读查隔离数据根里的业务库。 */
  queue(sessionId: number): { kind: string; delivery: string; payload: Record<string, unknown> }[] {
    const db = new DatabaseSync(path.join(this.dataDir!, ".cosir", "storage", "app.sqlite3"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT kind, delivery, payload FROM session_messages WHERE session_id = ? ORDER BY id").all(sessionId) as { kind: string; delivery: string; payload: string }[];
      return rows.map((row) => ({ kind: row.kind, delivery: row.delivery, payload: JSON.parse(row.payload) as Record<string, unknown> }));
    } finally {
      db.close();
    }
  }

  /** 后端日志里某个结构化事件出现的次数（需 `logLevel: "info"` 才落 info 级事件）。 */
  logEvents(event: string): number {
    const dir = path.join(this.dataDir!, ".cosir", "logs");
    if (!existsSync(dir)) return 0;
    return readdirSync(dir)
      .filter((name) => name.startsWith("backend-"))
      .reduce((count, name) => count + readFileSync(path.join(dir, name), "utf8").split("\n").filter((line) => line.includes(`"${event}"`)).length, 0);
  }

  /** 正文里含 `marker` 的流式模型请求（按会话特征分组：任务标记、会话里说过的话）。 */
  requestsWith(marker: string): ModelRequest[] {
    return this.modelRequests.filter((request) => request.stream && request.messages.some((message) => messageText(message).includes(marker)));
  }

  /** 以用户身份给会话发一条消息（与页面发送同一个命令）；`queue` 是 ⌘回车的排队意图。 */
  async say(sessionId: number, text: string, { queue = false } = {}): Promise<void> {
    const response = await this.api.post(`/sessions/${sessionId}/messages`, {
      data: {
        message: { role: "user", parts: [{ type: "text", text }] },
        modelConfigId: "scripted/scripted-model", reasoningEffort: "high", queue, clientMessageId: randomBytes(8).toString("hex"),
      },
    });
    expect(response.ok(), await response.text()).toBe(true);
  }

  /** 本工作区未开始的会话（新会话页背后的那一个）。 */
  async unstartedSession(): Promise<number> {
    const response = await this.api.put(`/workspaces/${this.workspaceId}/unstarted-session`);
    expect(response.ok()).toBe(true);
    return (await response.json()).session_id;
  }

  async sessions(): Promise<{ session_id: number; title: string | null; session_type: string; extra?: Record<string, unknown> }[]> {
    return (await this.api.get(`/workspaces/${this.workspaceId}/sessions`)).json();
  }

  async stop(): Promise<void> {
    await this.stopServer();
    await this.context?.dispose();
    this.context = undefined;
    await this.model?.stop();
    // 排查时设 COSIR_E2E_KEEP_DATA=1 保留数据根（日志在 .cosir/logs）。
    if (this.dataDir && !process.env.COSIR_E2E_KEEP_DATA) rmSync(this.dataDir, { recursive: true, force: true });
  }

  private async stopServer(): Promise<void> {
    const server = this.server;
    if (server && server.exitCode === null && server.signalCode === null) {
      const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
      server.stdin?.end();
      const graceful = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 8_000))]);
      if (!graceful) {
        server.kill("SIGKILL");
        await exited;
      }
    }
    this.server = undefined;
  }

  /** 把页面发往内存测试服务的全部请求改写到真实后端，带上本机身份。 */
  async route(page: Page): Promise<void> {
    await page.route((url) => url.origin === API_ORIGIN, (route) =>
      route.continue({
        headers: { ...route.request().headers(), ...this.identity },
        url: route.request().url().replace(API_ORIGIN, REAL_BACKEND_ORIGIN),
      }),
    );
  }
}
