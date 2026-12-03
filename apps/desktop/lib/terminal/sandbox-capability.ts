import { useEffect, useState } from "react";
import { getApiBaseUrl, requestJson } from "@/lib/http/client";

/**
 * 本机终端沙箱能力（后端 `GET /terminal/sandbox`，探测还在跑时后端等它出结论，所以没有「探测中」）。
 * `inconclusive` 只表示这次没探出结论（偶发失败），不能当成不支持；只有 `unsupported` 才禁用请求批准。
 * `grants_enforceable` 只看平台、任何时候都有确定值：系统配置据此显示「终端沙箱」。
 */
export type SandboxStatus = "supported" | "unsupported" | "inconclusive";
export type SandboxCapability = { status: SandboxStatus; reason: string; grants_enforceable: boolean };

// 机器级事实：每代后端（地址不同）取一次。只缓存确定的结论，与后端同一口径；没结论与请求失败下次重试。
let cached: { base: string; capability: SandboxCapability } | null = null;
let inflight: { base: string; promise: Promise<SandboxCapability> } | null = null;

export function loadSandboxCapability(): Promise<SandboxCapability> {
  const base = getApiBaseUrl();
  if (cached?.base === base) return Promise.resolve(cached.capability);
  if (inflight?.base === base) return inflight.promise;
  const promise = requestJson<SandboxCapability>("/terminal/sandbox").then((capability) => {
    if (capability.status !== "inconclusive") cached = { base, capability };
    return capability;
  }).finally(() => { if (inflight?.promise === promise) inflight = null; });
  inflight = { base, promise };
  return promise;
}

/** 选择器与配置页读它：`null` 表示还没取到或取失败（失败只记在 `error`）；`retry` 重新要一次结论。 */
export function useSandboxCapability(): { capability: SandboxCapability | null; error: string; retry: () => void } {
  const [state, setState] = useState<{ capability: SandboxCapability | null; error: string }>(() => ({ capability: cached?.base === getApiBaseUrl() ? cached.capability : null, error: "" }));
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    loadSandboxCapability().then(
      (capability) => { if (alive) setState({ capability, error: "" }); },
      () => { if (alive) setState({ capability: null, error: "无法检查终端沙箱" }); },
    );
    return () => { alive = false; };
  }, [attempt]);
  const retry = () => {
    setState({ capability: null, error: "" });
    setAttempt((count) => count + 1);
  };
  return { ...state, retry };
}
