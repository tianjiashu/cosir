import { useCallback, useEffect, useState } from "react";

import { discoverModels, type DiscoveredModel, type ModelEndpoint } from "@/lib/api/model-connections";
import { frontendLog } from "@/lib/logging/frontend-log";
import { endpointComplete } from "./model-protocols";

export type ModelDiscovery =
  /** 还缺地址或 Key，没法发现。 */
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; models: DiscoveredModel[] }
  /** 接口成功但没有模型：不是错误，`reason` 说明接下来怎么办。 */
  | { status: "empty"; reason: string }
  /** 没拉到：`reason` 是受控的失败原因，`vendorMessage` 是厂商的原话（没有，或请求没到本机后端时为 null）。 */
  | { status: "failed"; reason: string; vendorMessage: string | null };

/**
 * 按协议、连接地址与 Key 拉取远端模型目录（输入停顿 450ms 后发起，改动即取消上一次并丢弃旧目录）。
 *
 * 地址与 Key 填够了（`endpointComplete`）才发起。没有目录可选分两种：失败（厂商接口失败——鉴权、地址、
 * 网络，文案与厂商原话都来自后端；或请求没到本机后端）与接口成功但没有模型。`retry` 原样再拉一次：
 * 网络之类的失败字段不用改，靠它重拉。
 */
export function useModelDiscovery({ protocol, base_url, api_key }: ModelEndpoint): { discovery: ModelDiscovery; retry: () => void } {
  const [discovery, setDiscovery] = useState<ModelDiscovery>({ status: "idle" });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((count) => count + 1), []);

  useEffect(() => {
    const endpoint = { protocol, base_url: base_url.trim(), api_key: api_key.trim() };
    if (!endpointComplete(endpoint)) {
      setDiscovery({ status: "idle" });
      return;
    }
    setDiscovery({ status: "loading" });
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      discoverModels(endpoint, { signal: controller.signal })
        .then(({ models, error_message, vendor_message }) => {
          setDiscovery(
            error_message !== null
              ? { status: "failed", reason: error_message, vendorMessage: vendor_message }
              : models.length > 0
                ? { status: "ready", models }
                : { status: "empty", reason: "接口没有返回模型，可在下方手动输入" },
          );
        })
        .catch((cause) => {
          if (controller.signal.aborted) return;
          setDiscovery({ status: "failed", reason: "未能获取模型列表，可重试或在下方手动输入", vendorMessage: null });
          void frontendLog("WARNING", "model_config_discovery_failed", "模型目录自动发现失败", {
            data: { protocol, base_url: endpoint.base_url },
            error: cause,
          });
        });
    }, 450);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [protocol, base_url, api_key, attempt]);

  return { discovery, retry };
}
