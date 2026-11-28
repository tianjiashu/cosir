import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, request as playwrightRequest, type APIRequestContext, type Page } from "@playwright/test";

import { API_ORIGIN, REAL_BACKEND_ORIGIN, REAL_BACKEND_PORT } from "./e2e-env";

/**
 * 对话链路的真实集成夹具：用生产入口（`python -m app`，完整 lifespan、actor、ReAct、SQLite、工具注册表）拉起后端，
 * 数据根在系统临时目录（`CODING_AGENT_DATA_DIR`），不碰用户数据；模型是本进程里的 OpenAI 兼容接口
 * （`ScriptedModel`），后端经 OpenAI SDK 真实走 HTTP 调它。页面照常连 Vite，`route` 把发往内存测试服务的请求
 * 全部改写到这里并带上本机身份，对应生产里宿主网络钩子的注入。
 *
 * 与 `workspace-files-backend.ts` 共用每个 worker 的真实后端端口：用到它们的文件各自 beforeAll 拉起、afterAll 停掉，
 * 同一 worker 内串行。
 */

export type ChatMessage = { role: string; content?: unknown; tool_calls?: unknown[] };
export type ModelRequest = { messages: ChatMessage[]; tools: { function: { name: string } }[]; stream: boolean };
/** `hold`：回应前先等它（让某个会话停在模型里，用例在这期间操作）。 */
export type ModelTurn = { content?: string; toolCall?: { name: string; args: Record<string, unknown> }; hold?: Promise<void> };
/** 按请求决定这一步回什么；`input` 是本回合的输入（最后一条不是系统通知的 user 消息），`toolResults` 是它之后的工具结果数。 */
export type ModelScript = (request: { input: string; toolResults: number; tools: Set<string>; raw: ModelRequest }) => ModelTurn;

export function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  if (Array.isArray(message.content)) return message.content.map((part) => (part as { text?: string }).text ?? "").join("");
  return "";
}

/** 后端的 OpenAI 兼容模型：流式请求按脚本回正文或一次工具调用，非流式（会话标题支线）回固定 JSON。 */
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

  /** `supportsReasoningEffort` 是模型声明的能力；主 Agent 默认要求推理强度，声明为假时可复现它的失败路径。 */
  async start(script: ModelScript, { supportsReasoningEffort = true } = {}): Promise<void> {
    this.model = new ScriptedModel(script);
    const baseUrl = await this.model.start();
    const dataDir = mkdtempSync(path.join(tmpdir(), "cosir-conversation-e2e-"));
    this.dataDir = dataDir;
    mkdirSync(path.join(dataDir, ".cosir", "config"), { recursive: true });
    writeFileSync(path.join(dataDir, ".cosir", "config", "models.json"), JSON.stringify({
      connections: [{ id: "scripted", name: "脚本模型", base_url: baseUrl, api_key: "test-key", models: [{ model_name: "scripted-model", context_window_k: 128, supports_reasoning_effort: supportsReasoningEffort }] }],
    }));
    this.workspaceRoot = path.join(dataDir, "workspace");
    mkdirSync(this.workspaceRoot);
    writeFileSync(path.join(this.workspaceRoot, "b.py"), "def side():\n    return 1\n");

    const backend = path.resolve(process.cwd(), "../backend");
    const python = path.join(backend, process.platform === "win32" ? ".venv/Scripts/python.exe" : ".venv/bin/python");
    const server = spawn(python, ["-m", "app"], {
      cwd: backend,
      env: {
        ...process.env,
        CODING_AGENT_DATA_DIR: dataDir,
        CODING_AGENT_PORT: String(REAL_BACKEND_PORT),
        CODING_AGENT_RELOAD: "false",
        CODING_AGENT_LOG_LEVEL: "warning",
        CODING_AGENT_API_TOKEN: this.identity["x-cosir-capability"],
        // stdin 是从不写入的管道：worker 退出时由系统关闭，后端读到 EOF 自行退出（`app/parent_watch.py`）。
        CODING_AGENT_PARENT_PIPE: "stdin",
      },
      stdio: "pipe",
    });
    this.server = server;
    server.stderr?.on("data", (chunk) => { this.output += String(chunk); });
    server.stdout?.on("data", (chunk) => { this.output += String(chunk); });
    this.context = await playwrightRequest.newContext({ baseURL: REAL_BACKEND_ORIGIN, extraHTTPHeaders: this.identity });
    await expect.poll(async () => {
      if (server.exitCode !== null) throw new Error(`后端退出：${this.output}`);
      try {
        return (await this.api.get("/health")).ok();
      } catch {
        return false;
      }
    }, { timeout: 60_000 }).toBe(true);
    const workspace = await (await this.api.post("/workspaces", { data: { name: "集成工作区", root_path: this.workspaceRoot } })).json();
    this.workspaceId = workspace.workspace_id;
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
    await this.context?.dispose();
    this.context = undefined;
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
    await this.model?.stop();
    // 排查时设 COSIR_E2E_KEEP_DATA=1 保留数据根（日志在 .cosir/logs）。
    if (this.dataDir && !process.env.COSIR_E2E_KEEP_DATA) rmSync(this.dataDir, { recursive: true, force: true });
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
