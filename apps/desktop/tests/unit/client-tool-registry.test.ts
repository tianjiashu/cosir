import { afterEach, describe, expect, it, vi } from "vitest";

import type { BrowserHost } from "@/electron/main/browser/browser-host";
import { ClientToolRegistry } from "@/electron/main/client-tools/client-tool-registry";
import contract from "@/electron/main/client-tools/contract.json";
import { desktopClientTools } from "@/electron/main/desktop-client-tools";
import { HostMethodError } from "@/electron/main/host-link/method-registry";
import type { WidgetCheckEnvironment } from "@/electron/main/widgets/widget-check";

/**
 * 客户端工具的公用部分，全部用一个与浏览器无关的工具验证：加一类新工具只需契约里有它、注册一个执行函数，校验、时限与取消
 * 都不用再写。
 */

const schemas = {
  demo_greet: { type: "object", properties: { name: { type: "string" }, shout: { type: ["boolean", "null"] } }, required: ["name", "shout"], additionalProperties: false },
};
const envelope = (overrides: Record<string, unknown> = {}) => ({
  name: "demo_greet", session_id: 7, arguments: { name: "Ada", shout: null }, context: { locale: "zh" }, timeout_ms: 5_000, ...overrides,
});
const run = (tools: ClientToolRegistry, params: unknown, signal = new AbortController().signal) => tools.handle(params, { signal, meta: {} });
const codeOf = (pending: Promise<unknown>) => pending.then(() => "no error", (error: unknown) => (error as HostMethodError).code);

afterEach(() => vi.useRealTimers());

describe("ClientToolRegistry", () => {
  it("hands the handler validated arguments, the backend's context and the session", async () => {
    const tools = new ClientToolRegistry(schemas);
    tools.register("demo_greet", async (call) => ({ ...call }));
    expect(tools.names()).toEqual(["demo_greet"]);
    expect(await run(tools, envelope())).toEqual({ sessionId: 7, args: { name: "Ada", shout: null }, context: { locale: "zh" }, timeoutMs: 5_000 });
  });

  // 目的：不合契约的调用到不了执行函数；潜在缺陷：漏了字段或多了字段仍被执行。
  it.each([
    ["a missing argument", { arguments: { name: "Ada" } }],
    ["an unknown argument", { arguments: { name: "Ada", shout: null, extra: 1 } }],
    ["arguments that are not an object", { arguments: null }],
    ["a context that is not an object", { context: [] }],
    ["a bad session", { session_id: 0 }],
    ["no time limit", { timeout_ms: undefined }],
    ["a tool outside the contract", { name: "demo_other" }],
  ])("rejects %s", async (_label, overrides) => {
    const tools = new ClientToolRegistry(schemas);
    const handler = vi.fn(async () => null);
    tools.register("demo_greet", handler);
    expect(await codeOf(run(tools, envelope(overrides)))).toBe("INVALID_PARAMS");
    expect(handler).not.toHaveBeenCalled();
  });

  it("stops at the time limit the request carries", async () => {
    vi.useFakeTimers();
    const tools = new ClientToolRegistry(schemas);
    let seen: AbortSignal | null = null;
    tools.register("demo_greet", (_call, signal) => { seen = signal; return new Promise(() => {}); });
    const code = codeOf(run(tools, envelope({ timeout_ms: 1_000 })));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await code).toBe("DEADLINE_EXCEEDED");
    expect(seen!.aborted).toBe(true);
  });

  it("refuses names outside the contract and duplicates at assembly", () => {
    const tools = new ClientToolRegistry(schemas);
    expect(() => tools.register("demo_other", async () => null)).toThrow(/not in the contract/);
    tools.register("demo_greet", async () => null);
    expect(() => tools.register("demo_greet", async () => null)).toThrow(/already registered/);
  });
});

// 目的：后端定义的每个客户端工具桌面端都有执行函数；潜在缺陷：Python 加了工具、忘了在桌面端实现，上线后才发现用不了。
it("the desktop implements every tool in the contract", () => {
  expect(desktopClientTools({} as BrowserHost, {} as WidgetCheckEnvironment).names().sort()).toEqual(Object.keys(contract.tools).sort());
});
