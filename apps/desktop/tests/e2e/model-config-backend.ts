import type { Page } from "@playwright/test";

import { API_ORIGIN } from "./e2e-env";

/**
 * 模型配置接口（`/configuration/model-connections`）的模拟后端与夹具：`model-config-panel.spec.ts` 的行为用例
 * 与界面截图 spec 共用，契约只在这里描述一遍。
 */
export type Protocol = "openai" | "anthropic";
export type Model = {
  config_id: string;
  connection_id: string;
  model_name: string;
  context_window_k: number;
  effort_levels: string[];
  supports_image: boolean;
};
export type Connection = { connection_id: string; name: string; protocol: Protocol; base_url: string; api_key: string; models: Model[] };
export type Discovered = { model_name: string; display_name: string | null; context_window_k: number | null; supports_image: boolean | null; effort_levels: string[] | null };

export const ROOT = "/configuration/model-connections";
export const FILE_PATH = "/home/test/.cosir/config/models.json";

export type DiscoveryFailure = { error_code: string; error_message: string; vendor_message: string | null };

/** Anthropic 的模型发现结果：官方接口报了全部能力。第三个没有展示名、不能看图、没有强度档位。 */
export const CLAUDE_MODELS: Discovered[] = [
  { model_name: "claude-opus-5-5", display_name: "Claude Opus 5.5", context_window_k: 1000, supports_image: true, effort_levels: ["low", "medium", "high", "xhigh", "max"] },
  { model_name: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", context_window_k: 200, supports_image: true, effort_levels: ["low", "medium", "high"] },
  { model_name: "claude-text-1", display_name: null, context_window_k: 1500, supports_image: false, effort_levels: [] },
];

/**
 * 请求体不符合后端契约的地方：模拟后端发现即记下并回 422。用到这个模拟后端的 spec 在每个用例前清空、
 * 用例结束时断言为空（`resetContractViolations` / `contractViolations`）。
 */
let violations: string[] = [];
export const resetContractViolations = () => { violations = []; };
export const contractViolations = (): readonly string[] => violations;

const sameKeys = (body: Record<string, unknown>, keys: string[]) => JSON.stringify(Object.keys(body).sort()) === JSON.stringify([...keys].sort());
const PROTOCOLS = new Set(["openai", "anthropic"]);
const MODEL_KEYS = ["model_name", "context_window_k", "supports_image"];
/** 模型字段：不分协议，接口报了档位才带 `effort_levels`。 */
const modelFieldsValid = (model: Record<string, unknown>) =>
  sameKeys(model, [...MODEL_KEYS, "effort_levels"]) || sameKeys(model, MODEL_KEYS);
/** 地址与 Key 不分协议都必填（后端 `require_endpoint`）。 */
const endpointValid = (body: Record<string, unknown>) =>
  PROTOCOLS.has(String(body.protocol)) && typeof body.base_url === "string" && body.base_url !== "" && typeof body.api_key === "string" && body.api_key !== "";

/**
 * 有状态的模型配置后端：按真实接口形状增删改，按协议分流发现结果，校验每个请求体的字段，
 * 并记录写入、发现与测试请求供断言。
 * `discoveryFailure` 让模型发现以这个原因失败；`vendorMessage` 是连接测试失败时附带的厂商原话。
 */
export function mockModelBackend(page: Page, initial: Connection[], {
  failing = new Set<string>(),
  /** OpenAI 的发现结果：只写模型名表示接口没报能力。 */
  discovered = [] as (string | Discovered)[],
  claudeModels = CLAUDE_MODELS,
  discoveryFailure = null as DiscoveryFailure | null,
  vendorMessage = null as string | null,
  testDelayMs = 0,
} = {}) {
  const connections = structuredClone(initial);
  const calls = {
    tests: [] as Record<string, unknown>[],
    discoveries: [] as Record<string, unknown>[],
    writes: [] as { method: string; path: string; body: unknown }[],
  };
  const discovery = { failure: discoveryFailure, claudeModels };
  // 原样保存请求带来的档位；没带（OpenAI 接口没报）时后端写入固定三档。
  const toModel = (connection: Pick<Connection, "connection_id" | "protocol">, fields: Record<string, unknown>): Model => ({
    ...(fields as Omit<Model, "config_id" | "connection_id" | "effort_levels">),
    effort_levels: (fields.effort_levels as string[] | undefined) ?? ["low", "high", "max"],
    config_id: `${connection.connection_id}/${String(fields.model_name)}`,
    connection_id: connection.connection_id,
  });

  void page.route(`${API_ORIGIN}${ROOT}**`, async (route) => {
    const request = route.request();
    const path = decodeURIComponent(new URL(request.url()).pathname);
    const body = request.postDataJSON() as Record<string, unknown> | null;
    const reject = (reason: string) => {
      violations.push(`${request.method()} ${path}: ${reason} ${JSON.stringify(body)}`);
      return route.fulfill({ status: 422, json: { detail: reason } });
    };
    const checkModels = (models: unknown) =>
      Array.isArray(models) && models.length > 0 && models.every((model) => modelFieldsValid(model as Record<string, unknown>));

    if (request.method() === "GET") return route.fulfill({ json: { path: FILE_PATH, connections } });
    if (path === `${ROOT}/discover`) {
      if (!sameKeys(body!, ["protocol", "base_url", "api_key"]) || !endpointValid(body!)) return reject("发现请求须恰好是 protocol、base_url、api_key，地址与 Key 非空");
      calls.discoveries.push(body!);
      const models: Discovered[] = body!.protocol === "anthropic"
        ? discovery.claudeModels
        : discovered.map((model) => typeof model === "string"
          ? { model_name: model, display_name: null, context_window_k: null, supports_image: null, effort_levels: null }
          : model);
      return route.fulfill({ json: discovery.failure ? { models: [], ...discovery.failure } : { models, error_code: null, error_message: null, vendor_message: null } });
    }
    if (path === `${ROOT}/test`) {
      const testModel = Object.fromEntries(Object.entries(body!).filter(([key]) => !["protocol", "base_url", "api_key"].includes(key)));
      if (!endpointValid(body!) || !modelFieldsValid(testModel)) return reject("测试请求须是协议、非空的地址与 Key，加模型字段");
      calls.tests.push(body!);
      if (testDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, testDelayMs));
      const ok = !failing.has(String(body!.model_name));
      return route.fulfill({
        json: ok
          ? { success: true, elapsed_ms: 8, error_code: null, error_message: null, vendor_message: null }
          : { success: false, elapsed_ms: 5, error_code: "model_not_found", error_message: "模型不存在", vendor_message: vendorMessage },
      }).catch(() => undefined);
    }
    if (request.method() === "DELETE" && !path.slice(ROOT.length + 1).includes("/")) {
      calls.writes.push({ method: request.method(), path, body });
      connections.splice(connections.findIndex((item) => item.connection_id === path.slice(ROOT.length + 1)), 1);
      return route.fulfill({ json: {} });
    }
    if (path === ROOT) {
      const { models, ...fields } = body as Omit<Connection, "connection_id" | "models"> & { models: Record<string, unknown>[] };
      if (!sameKeys(fields, ["name", "protocol", "base_url", "api_key"]) || !endpointValid(fields) || !checkModels(models)) return reject("新建连接须带协议、非空的地址与 Key 和模型字段");
      calls.writes.push({ method: request.method(), path, body });
      const identity = { connection_id: String(fields.name).toLowerCase(), protocol: fields.protocol };
      const created = { ...fields, ...identity, models: models.map((model) => toModel(identity, model)) };
      connections.push(created);
      return route.fulfill({ json: created });
    }
    const [connectionId, , ...modelName] = path.slice(ROOT.length + 1).split("/");
    const connection = connections.find((item) => item.connection_id === connectionId)!;
    if (modelName.length > 0) {
      calls.writes.push({ method: request.method(), path, body });
      const model = connection.models.find((item) => item.model_name === modelName.join("/"))!;
      Object.assign(model, body);
      return route.fulfill({ json: model });
    }
    if (path.endsWith("/models")) {
      const { models } = body as { models: Record<string, unknown>[] };
      if (!checkModels(models)) return reject("追加模型须是合法的模型字段");
      connection.models.push(...models.map((model) => toModel(connection, model)));
    } else {
      if (Object.keys(body!).some((key) => !["name", "base_url", "api_key"].includes(key))) return reject("更新连接只收 name、base_url、api_key");
      if (body!.base_url === "" || body!.api_key === "") return reject("更新连接不能清空地址或 Key");
      Object.assign(connection, body);
    }
    calls.writes.push({ method: request.method(), path, body });
    return route.fulfill({ json: connection });
  });
  // `connections` 外露：测试可以模拟配置文件在外部被改（手改、git、Agent），下一次读取即可见。
  return { calls, failing, connections, discovery };
}

export const demo: Connection = {
  connection_id: "demo",
  name: "Demo",
  protocol: "openai",
  base_url: "https://api.example.com/v1",
  api_key: "test-api-key",
  models: [{ config_id: "demo/demo-model", connection_id: "demo", model_name: "demo-model", context_window_k: 128, effort_levels: ["low", "high", "max"], supports_image: false }],
};

export const claude: Connection = {
  connection_id: "anthropic",
  name: "Anthropic",
  protocol: "anthropic",
  base_url: "https://api.anthropic.com",
  api_key: "sk-ant-0",
  models: [{ config_id: "anthropic/claude-opus-5-5", connection_id: "anthropic", model_name: "claude-opus-5-5", context_window_k: 1000, effort_levels: ["low", "medium", "high", "xhigh", "max"], supports_image: true }],
};
