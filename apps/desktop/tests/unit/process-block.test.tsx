import type { TransportToolCallPart } from "@/lib/assistant/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
const overrides = vi.hoisted(() => new Map<string, boolean>());
vi.mock("@/lib/assistant/turn/disclosure-store", async (original) => ({
  ...await original<typeof import("@/lib/assistant/turn/disclosure-store")>(),
  useDisclosure: (_sessionId: number, key: string, defaultOpen: boolean) => [overrides.get(key) ?? defaultOpen, () => undefined],
}));
import { ProcessBlock } from "@/components/conversation/turn/process-block";
import { ActivityStatus } from "@/components/conversation/turn/thinking-label";
import { layoutOf } from "../support/turn-layout";
import { toolCallPart } from "./transport-fixtures";
import type { TransportMessagePart } from "@/lib/assistant/contract";
const call = (id: string, status: TransportToolCallPart["status"] = "completed") => toolCallPart(id, "read_file", { status });
function render(status: TransportToolCallPart["status"] = "completed") {
  const group = layoutOf([call("a"), call("b", status)], status === "running" ? "running" : "settled").blocks[0];
  if (group.kind !== "activity") throw new Error("Expected activity interval");
  // 汇总缩略图经打开器把读到的图对应回文件（`useOpenLink` 要 QueryClient）。
  return renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ProcessBlock sessionId={1} messageId="m" group={group} renderCall={(item, visible) => <span data-call={item.part.toolCallId} data-visible={visible} />} />
    </QueryClientProvider>,
  );
}
beforeEach(() => overrides.clear());
describe("activity group", () => {
  it("folds successful details and keeps an accurate call count", () => {
    const html = render();
    expect(html).toContain("读取文件 2 次");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('data-call="a" data-visible="false"');
  });
  it("folds running calls as well as completed calls", () => {
    expect(render("running")).toContain('data-call="b" data-visible="false"');
    expect(render("running")).toContain('data-call="a" data-visible="false"');
  });
  // 目的：段头图标与状态同源、收起时整个调用容器隐藏；潜在缺陷：思考与执行切换时图标位消失导致文字横移、竖线在收起时残留。
  it("leads the head with an icon and hangs calls under one railed container", () => {
    const settled = render();
    const head = settled.slice(settled.indexOf('data-slot="activity-head"'), settled.indexOf("</button>"));
    expect(head).toContain('data-slot="activity-icon"');
    expect(head).toContain("lucide-eye");
    expect(settled).toMatch(/data-slot="activity-calls" hidden=""/);
    expect(settled.match(/data-slot="activity-calls"/g)).toHaveLength(1);
    const running = render("running");
    const live = running.slice(running.indexOf('data-slot="current-activity"'));
    expect(live).toContain('data-slot="activity-icon"');
    overrides.set("activity:m:interval:0", true);
    expect(render()).not.toMatch(/data-slot="activity-calls" hidden/);
  });
  // 目的：思考也占住图标格；潜在缺陷：思考与执行来回切换时整格消失，文字左右横跳。
  it("keeps the icon slot while thinking", () => {
    const html = renderToStaticMarkup(<ActivityStatus feedback={{ icon: null, label: "思考中", animated: true }} />);
    expect(html).toContain('data-slot="activity-icon"');
    expect(html).toContain("rounded-full");
    expect(html).not.toContain("lucide");
  });
  it("restores user disclosure and retains error/cancel summaries", () => {
    overrides.set("activity:m:interval:0", true);
    expect(render()).toContain('data-call="a" data-visible="true"');
    expect(render("failed")).toContain("1 个失败");
    expect(render("cancelled")).toContain("1 个取消");
  });
});

// 目的：产出上浮到汇总行；潜在缺陷：缩略图嵌进展开按钮（按钮套按钮）、改动量缺失、超过 3 张全铺开。
describe("activity row outputs", () => {
  const asset = (c: string) => c.repeat(64);
  const parts: TransportMessagePart[] = [
    toolCallPart("e", "edit_file", { status: "completed", displayData: { kind: "file-changes", changes: [{ workspacePath: "a.ts", absolutePath: "/w/a.ts", status: "modified", patch: null, insertions: 12, deletions: 3 }] } }),
    ...["a", "b", "c", "d", "e"].map((c) => toolCallPart(`r-${c}`, "read_file", { status: "completed", displayData: { kind: "image-read", path: `${c}.png`, asset_id: asset(c), width: 1, height: 1 } })),
  ];
  it("shows the summed diff in the head and the latest three images beside it", () => {
    const group = layoutOf(parts, "settled").blocks[0];
    if (group.kind !== "activity") throw new Error("Expected activity interval");
    const html = renderToStaticMarkup(<QueryClientProvider client={new QueryClient()}><ProcessBlock sessionId={1} messageId="m" group={group} renderCall={() => null} /></QueryClientProvider>);
    const head = html.slice(html.indexOf('data-slot="activity-head"'), html.indexOf("</button>"));
    expect(head).toContain("+12");
    expect(head).toContain("−3");
    expect(head).not.toContain("image-tile");
    const images = html.slice(html.indexOf('data-slot="activity-images"'));
    expect(images.match(/data-slot="image-tile"/g)).toHaveLength(3);
    expect(images).toContain("+2");
    // 附件地址只按 asset id 拼，不依赖工作区：最近三张都有图片地址。
    expect(images).toContain('alt="e.png"');
    expect(images).toContain("/attachments/" + "e".repeat(64) + "/content");
    expect(images).not.toContain('alt="a.png"');
  });
});
