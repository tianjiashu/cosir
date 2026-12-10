import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
vi.mock("@/lib/assistant/turn/disclosure-store", () => ({
  fileKey: (id: string, path: string) => `${id}:${path}`,
  fileOperationsKey: (id: string, path: string) => `ops:${id}:${path}`,
  changesKey: (id: string) => `changes:${id}`,
  // 卡片自身按给定的默认值（收起），文件行一律展开，便于断言正文。
  useDisclosure: (_sessionId: number, key: string, initial: boolean) => [key.startsWith("changes:") ? initial : true, () => undefined],
  useDisclosureStore: { getState: () => ({ reset: () => undefined }) },
}));
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ChangesCard, type ChangesCardProps } from "@/components/conversation/turn/changes-card";
import { aggregateChanges } from "@/lib/assistant/turn/turn-layout";
import { toolCallPart } from "./transport-fixtures";

/** 文件行要解析打开目标（`useOpenLink` 读查询缓存），静态渲染也给一个查询客户端；没有工作区时行只有展开、没有「打开」。 */
const render = (props: ChangesCardProps) => renderToStaticMarkup(
  <QueryClientProvider client={new QueryClient()}><ChangesCard {...props} /></QueryClientProvider>,
);

describe("file operation history", () => {
  it("renders the correct operation after the display boundary filters an invalid entry", () => {
    const patch = "diff --git a/a.ts b/a.ts\n--- /dev/null\n+++ b/a.ts\n@@ -0,0 +1 @@\n+x\n";
    const card = aggregateChanges([{ index: 0, part: toolCallPart("write", "write_file", {
      displayData: { kind: "file-changes", changes: [null, { workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "added", patch, insertions: 1 }] },
    }) }]);
    const html = render({ card, sessionId: 1, messageId: "m" });
    expect(html).toContain("新建");
    expect(html).toContain("a.ts");
    expect(html).not.toContain("改动过大");
  });

  // 目的：同一文件改了又改时，卡片上的每个数字都是本回合净变化，过程降一层；
  // 潜在缺陷：头部累加两次操作（显示 +8 −4），或把净状态说成最后一次操作的状态。
  it("reports the net change per file and keeps the operation history one level down", () => {
    const nets = [undefined, { insertions: 5, deletions: 1 }];
    const calls = ["added", "modified"].map((status, index) => ({ index, part: toolCallPart(`c${index}`, "write_file", {
      status: "completed", displayData: { kind: "file-changes", changes: [{ workspacePath: "a.ts", absolutePath: "/w/a.ts", status, insertions: index ? 8 : 0, deletions: index ? 0 : 4, net: nets[index] }] },
    }) }));
    const card = aggregateChanges(calls);
    const html = render({ card, sessionId: 1, messageId: "m" });
    expect(html).toContain("文件操作");
    // 头部报净增删，不是两次操作之和（+8 −4）。
    expect(html).toContain("+5");
    expect(html).toContain("−1");
    expect(html).not.toContain("次调用");
    expect(html).toContain("本回合 2 次操作");
    // 状态按第一次操作定：本回合新建又改过，仍是新建。
    expect(html).toContain("新建");
    expect(html).not.toContain("本轮改动");
  });

  it("caps a long list at the row budget and offers to expand it", () => {
    const calls = Array.from({ length: 10 }, (_, index) => ({ index, part: toolCallPart(`c${index}`, "write_file", {
      status: "completed", displayData: { kind: "file-changes", changes: [{ workspacePath: `f${index}.ts`, absolutePath: `/w/f${index}.ts`, status: "modified", insertions: 1, deletions: 0 }] },
    }) }));
    const html = render({ card: aggregateChanges(calls), sessionId: 1, messageId: "m" });
    expect(html).toContain("max-h-64");
    expect(html).toContain("还有 2 个文件");
  });
});
