import { postJson, requestJson, sendJson, type RequestOptions } from "@/lib/http/client";
import type { ReasoningEffort } from "@/lib/model/reasoning-effort";

/** 连接测试会真实请求模型接口（含首 token 等待），明显长于默认 JSON 超时。 */
const CONNECTION_TEST_TIMEOUT_MS = 120_000;

/** 连接走的接口协议；建好后不可改。 */
export type ModelProtocol = "openai" | "anthropic";

/** 一个模型的上下文窗口与是否能看图：先取模型发现接口报的；OpenAI 连接下用户可改、没报时由用户填，Anthropic 连接下只读。 */
export type ModelCapabilities = {
  context_window_k: number;
  supports_image: boolean;
};

/**
 * 新增或测试一个模型时提交的字段。`effort_levels` 原样取自发现结果（或已保存的模型），没有就不带，由后端写入
 * 固定档位。构造见配置页的 `modelConfigFields`。
 */
export type ModelConfigFields = ModelCapabilities & { model_name: string; effort_levels?: ReasoningEffort[] };

/**
 * 连接下的一个可选模型；`config_id`（「连接 id/模型名」）是 Run 与 Agent 配置引用它用的 id。
 * `effort_levels` 是它支持的推理强度档位（由弱到强，空表示没有强度可选），界面只读。
 */
export type ModelConfig = ModelCapabilities & {
  model_name: string;
  config_id: string;
  connection_id: string;
  effort_levels: ReasoningEffort[];
};

/**
 * 一个模型接口的访问凭据及其下模型；Key 只用于本机编辑表单回显。
 * Anthropic 连接的 `base_url`、`api_key` 可以是空串：地址留空用官方地址，Key 留空用本机的 Anthropic 凭据。
 */
export type ModelConnection = {
  connection_id: string;
  name: string;
  protocol: ModelProtocol;
  base_url: string;
  api_key: string;
  models: ModelConfig[];
};

/** 发现与探活要走的接口：协议、地址与 Key（未保存的草稿连接也能用）。 */
export type ModelEndpoint = Pick<ModelConnection, "protocol" | "base_url" | "api_key">;

export type ModelConnectionFields = {
  name: string;
  base_url: string;
  api_key: string;
};

/** 探活结果：失败时后端必带稳定的错误分类与受控的失败说明，`vendor_message` 是厂商原话（可能没有）。 */
export type ModelConfigTestResult =
  | { success: true; elapsed_ms: number | null }
  | { success: false; elapsed_ms: number | null; error_code: string; error_message: string; vendor_message: string | null };

/**
 * 远端模型目录里的一个模型。能力字段只有厂商接口报了才有值（Anthropic 都有，OpenAI 协议看厂商），为 null 的由用户填。
 */
export type DiscoveredModel = {
  model_name: string;
  display_name: string | null;
  context_window_k: number | null;
  supports_image: boolean | null;
  effort_levels: ReasoningEffort[] | null;
};

/**
 * 模型发现的结果。失败时 `models` 为空、`error_message` 是受控文案、`vendor_message` 是厂商原话（可能没有）；
 * 成功但目录为空时三个错误字段都是 null。
 */
export type ModelDiscoveryResult = {
  models: DiscoveredModel[];
  error_code: string | null;
  error_message: string | null;
  vendor_message: string | null;
};

/** 模型配置文件：路径（配置页展示，供用户直接编辑）与全部连接；文件写坏时 400 并指出出错位置。 */
export type ModelConnectionsFile = {
  path: string;
  connections: ModelConnection[];
};

const ROOT = "/configuration/model-connections";
/** 连接 id 只含小写字母数字与 `-`；模型名可能带 `/`，后端用 path 参数接收，这里仍整体编码。 */
const modelPath = (connectionId: string, modelName: string) =>
  `${ROOT}/${connectionId}/models/${encodeURIComponent(modelName)}`;

export const getModelConnections = (options?: RequestOptions) =>
  requestJson<ModelConnectionsFile>(ROOT, options);

/** 新建连接与它的首批模型（至少一个模型）；返回写入后的连接。 */
export const createModelConnection = (input: ModelConnectionFields & { protocol: ModelProtocol; models: ModelConfigFields[] }) =>
  postJson<ModelConnection>(ROOT, input);

/** 只改传入的字段；不传 `api_key` 表示保留原 Key。协议不可改。 */
export const updateModelConnection = (connectionId: string, input: Partial<ModelConnectionFields>) =>
  sendJson<ModelConnection>(`${ROOT}/${connectionId}`, "PUT", input);

export const deleteModelConnection = (connectionId: string) =>
  requestJson<{ connection_id: string; deleted: boolean }>(`${ROOT}/${connectionId}`, { method: "DELETE" });

/** 给已有连接追加一批模型；已在该连接下的模型名整批被拒（409）。 */
export const addModelConfigs = (connectionId: string, models: ModelConfigFields[]) =>
  postJson<ModelConnection>(`${ROOT}/${connectionId}/models`, { models });

/** 改上下文窗口与图片输入；只对 OpenAI 协议连接下的模型有入口。 */
export const updateModelConfig = (connectionId: string, modelName: string, input: Partial<ModelCapabilities>) =>
  sendJson<ModelConfig>(modelPath(connectionId, modelName), "PUT", input);

export const deleteModelConfig = (connectionId: string, modelName: string) =>
  requestJson<{ config_id: string; deleted: boolean }>(modelPath(connectionId, modelName), { method: "DELETE" });

/** 按「这个接口 + 这个模型」做一次真实探活，不落库；模型字段与保存时提交的相同。 */
export const testDraftModelConfig = (
  input: ModelEndpoint & ModelConfigFields,
  options?: Pick<RequestOptions, "signal">,
) => postJson<ModelConfigTestResult>(`${ROOT}/test`, input, { ...options, timeoutMs: CONNECTION_TEST_TIMEOUT_MS });

/** 远端模型目录；远端失败不是 HTTP 错误，原因在结果里（见 {@link ModelDiscoveryResult}）。 */
export const discoverModels = (
  input: ModelEndpoint,
  options?: RequestOptions,
) => postJson<ModelDiscoveryResult>(`${ROOT}/discover`, input, options);
