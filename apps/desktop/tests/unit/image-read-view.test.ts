import { describe, expect, it } from "vitest";

import { callImages } from "@/lib/assistant/tools/call-images";
import { readImageReadDisplay } from "@/lib/assistant/tools/image-read-display";
import { resolveCallView } from "@/components/conversation/tools/call-view-registry";
import { imageReadView } from "@/components/conversation/tools/call-views/image-read-view";
import { readFileView } from "@/components/conversation/tools/call-views/read-file-view";
import type { CallViewContext } from "@/components/conversation/tools/call-view";
import type { ToolArtifact } from "@/lib/assistant/tools/tool-artifact";

const SHA = "b".repeat(64);
const DISPLAY = { kind: "image-read", path: "docs/a.png", asset_id: SHA, width: 1280, height: 720 };
const context = {} as CallViewContext;

describe("image-read display", () => {
  it("reads the one image a call returns", () => {
    expect(readImageReadDisplay(DISPLAY)).toEqual({ path: "docs/a.png", assetId: SHA, width: 1280, height: 720, region: null });
    expect(callImages(DISPLAY)).toEqual([{ assetId: SHA, alt: "docs/a.png", name: "a.png", path: "docs/a.png" }]);
  });

  // 目的：图片地址只来自合法的附件 id；潜在缺陷：展示数据里的任意字符串被拼进图片地址。
  it("rejects malformed asset ids and incomplete payloads", () => {
    expect(readImageReadDisplay({ ...DISPLAY, asset_id: "../../etc" })).toBeNull();
    expect(readImageReadDisplay({ kind: "image-read", path: "a.png" })).toBeNull();
    expect(callImages({ ...DISPLAY, asset_id: "../../etc" })).toEqual([]);
  });

  // 目的：读图片的行与读文本的行同一套信息：尺寸代替行范围，都能打开原文件。潜在缺陷：读图没有去文件浏览器的入口。
  it("shows the size on the row and opens the original file", () => {
    const artifact = (displayData: Record<string, unknown>): ToolArtifact => ({presentation: "activity",
      backendStatus: "completed", awaitingUser: false, background: false, displayData, cancelReason: null,
    });
    const view = resolveCallView({ artifact: artifact(DISPLAY) } as CallViewContext);
    expect(view?.meta).toBe("1280×720");
    expect((view?.actions as React.ReactElement<{ path: string }>).props.path).toBe("docs/a.png");
    expect(imageReadView(DISPLAY, context)?.detail).toBeDefined();
    expect(resolveCallView({ artifact: artifact({ kind: "image-read" }) } as CallViewContext)).toBeNull();
  });

  // 目的：只看了原图一块时行上说清楚，看缩略图的人不会把局部当成整张。
  it("marks a region read on the row", () => {
    const region = { x: 10, y: 20, width: 300, height: 200 };
    expect(readImageReadDisplay({ ...DISPLAY, region })?.region).toEqual(region);
    expect(imageReadView({ ...DISPLAY, width: 300, height: 200, region }, context)?.meta).toBe("局部 · 300×200");
  });
});

describe("read-file-meta view", () => {
  const view = (line_range: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    readFileView({ kind: "read-file-meta", path: "src/a.py", file_size: 10, line_range, ...extra }, context);
  const lines = (line_range: Record<string, unknown>) =>
    (view(line_range)?.actions as React.ReactElement<{ lines?: { start: number; end: number } }>).props.lines;

  // 目的：「打开」选中读到的那一段；潜在缺陷：只定位起始行，用户看不出读到了哪里。
  it("opens the file with the range that was read", () => {
    expect(lines({ start: 10, end: 50 })).toEqual({ start: 10, end: 50 });
    expect(lines({ start: 1, end: 212 })).toEqual({ start: 1, end: 212 });
    expect(lines({ start: 500, end: "END" })).toEqual({ start: 500, end: 500 });
    expect(lines({ start: 1, end: "END" })).toBeUndefined();
  });

  // 目的：一页没读完时行范围就是说明；潜在缺陷：把「没读完」说成「文件过大」。
  it("describes a partial read by its range only", () => {
    expect(view({ start: 1, end: 212 })?.meta).toBe("L1-L212");
    expect(view({ start: 1, end: "END" })?.meta).toBeUndefined();
    expect(view({ start: 1, end: "END" }, { file_size: 0 })?.meta).toBe("空文件");
  });
});
