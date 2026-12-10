import { describe, expect, it } from "vitest";

import type { TransportDeliverable } from "@/lib/assistant/contract";
import { outputWatchKey } from "@/components/outputs/use-session-output-watch";
import { WorkspaceFileScope } from "@/lib/files/file-scope";
import { deliveredDirectory, deliveredFile, transportState } from "./transport-fixtures";

// 目的：监听的集合与侧栏「产出」同源（顶层会话清单），且只在清单变化时变；潜在缺陷：只看已加载消息，窗口外的
// 早期交付物在侧栏显示过期状态；或流式增量每帧换快照，键跟着变，监听反复重连并整体失效文件查询。
describe("outputWatchKey", () => {
  const workspace = WorkspaceFileScope.of(7, "/w");

  it("取顶层清单里的文件，按来源分组、排序去重，不看消息窗口", () => {
    const deliverables: TransportDeliverable[] = [
      deliveredFile("b.md"),
      deliveredDirectory("dist"),
      deliveredFile(null, { absolutePath: "/x/y.md" }),
      deliveredFile("a.png", { kind: "image" }),
    ];
    const outputs = transportState({ messages: [], outputs: deliverables }).outputs;
    expect(JSON.parse(outputWatchKey(outputs, workspace))).toEqual({ workspace: ["a.png", "b.md"], local: ["/x/y.md"] });
  });

  it("清单不变时换快照也是同一个键，清单或工作区变了才变", () => {
    const deliverables = [deliveredFile("a.md")];
    const first = outputWatchKey(transportState({ outputs: deliverables }).outputs, workspace);
    expect(outputWatchKey(transportState({ title: "流式中", outputs: deliverables }).outputs, workspace)).toBe(first);
    expect(outputWatchKey(transportState({ outputs: [deliveredFile("a.md"), deliveredFile("b.md")] }).outputs, workspace)).not.toBe(first);
    expect(JSON.parse(outputWatchKey(deliverables, null))).toEqual({ workspace: [], local: ["/w/a.md"] });
  });
});
