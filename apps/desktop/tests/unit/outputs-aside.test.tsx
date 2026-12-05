import { QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sessionRemoval } from "@/lib/removal/removal-registry";

// 服务端渲染读 zustand 的初始状态；卡片只经 useSessionOutputs 读，这里改成直接读当前状态。
vi.mock("@/lib/outputs/outputs-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/outputs/outputs-store")>();
  return { ...actual, useSessionOutputs: (sessionId: number | null) => (sessionId === null ? [] : actual.useOutputsStore.getState().sessions[sessionId] ?? []) };
});

import { OutputsBody, OutputsSummary, useOutputsHasContent } from "@/components/conversation-aside/outputs-card";
import { parseTransportState } from "@/lib/assistant/transport/snapshot-validation";
import { useOutputsStore } from "@/lib/outputs/outputs-store";
import { createQueryClient } from "@/lib/query/query-client";
import { deliveredFile, deliveredUrl, transportState } from "./transport-fixtures";

const render = (node: React.ReactNode) => renderToStaticMarkup(<QueryClientProvider client={createQueryClient()}>{node}</QueryClientProvider>);
afterEach(() => useOutputsStore.setState({ sessions: {} }));

// 目的：侧栏只镜像后端的会话清单；潜在缺陷：离开会话后按过期清单渲染，或删除后留着旧桶。
describe("useOutputsStore", () => {
  it("同步、离开时置空、删除后丢弃", () => {
    const list = [deliveredFile("a.md")];
    useOutputsStore.getState().sync(7, list);
    expect(useOutputsStore.getState().sessions[7]).toBe(list);
    useOutputsStore.getState().sync(7, null);
    expect(useOutputsStore.getState().sessions[7]).toBeNull();
    sessionRemoval.removed([7]);
    expect(useOutputsStore.getState().sessions).toEqual({});
  });
});

describe("产出卡", () => {
  it("有交付物才有内容；折叠摘要是条数；超过五条收进「显示更多」", () => {
    function HasContent() {
      return <>{String(useOutputsHasContent(7))}</>;
    }
    expect(render(<HasContent />)).toBe("false");
    const list = [...Array.from({ length: 6 }, (_, i) => deliveredFile(`f${i}.md`)), deliveredUrl("https://example.com/r")];
    useOutputsStore.getState().sync(7, list);
    expect(render(<HasContent />)).toBe("true");
    expect(render(<OutputsSummary sessionId={7} />)).toBe("7");
    const body = render(<OutputsBody sessionId={7} />);
    expect(body.match(/data-slot="aside-output"/g)).toHaveLength(5);
    expect(body).toContain("显示更多（2）");
    expect(body).toContain("f0.md");
    expect(body).not.toContain("f5.md");
  });
});

// 潜在缺陷：后端漏发清单或清单里有重复 key，前端照常渲染出两条。
describe("快照顶层 outputs", () => {
  it("必填、逐项校验、key 不重复", () => {
    expect(parseTransportState(transportState({ outputs: [deliveredFile("a.md")] })).outputs).toHaveLength(1);
    const missing: Record<string, unknown> = { ...transportState() };
    delete missing.outputs;
    expect(() => parseTransportState(missing)).toThrow("snapshot");
    expect(() => parseTransportState(transportState({ outputs: [deliveredFile("a.md"), deliveredFile("a.md")] }))).toThrow("key 不重复");
    expect(() => parseTransportState(transportState({ outputs: [{ ...deliveredFile("a.md"), size: "1" } as never] }))).toThrow("outputs[0]");
  });
});
