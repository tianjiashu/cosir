import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const host = vi.hoisted(() => ({ desktopHost: {} as object | null }));
vi.mock("@/lib/desktop-host", () => host);

import { OmittedOutputNotice } from "@/components/conversation/tools/terminal-output/omitted-notice";

const FULL_OUTPUT = "/Users/me/.cosir/scratch/7/tool-outputs/x.txt";
const links = { open: vi.fn() };

describe("OmittedOutputNotice", () => {
  beforeEach(() => {
    host.desktopHost = {};
  });

  it("没有省略行时不渲染", () => {
    expect(renderToStaticMarkup(<OmittedOutputNotice omittedLines={0} links={links} />)).toBe("");
    expect(renderToStaticMarkup(<OmittedOutputNotice links={links} />)).toBe("");
  });

  it("有省略行时写明省略数量，没有全文时不给入口", () => {
    const html = renderToStaticMarkup(<OmittedOutputNotice omittedLines={12} links={links} />);
    expect(html).toContain("前面省略 12 行");
    expect(html).not.toContain("<button");
  });

  // 完整输出在会话临时目录（工作区之外），只能交给系统在文件夹中显示。
  it("有完整输出时给出在文件夹中显示的入口", () => {
    const html = renderToStaticMarkup(<OmittedOutputNotice omittedLines={3} fullOutputPath={FULL_OUTPUT} links={links} />);
    expect(html).toContain("在文件夹中显示完整输出");
    expect(html).toContain("<button");
  });

  it("没有桌面宿主（浏览器开发模式）时只显示文字", () => {
    host.desktopHost = null;
    const html = renderToStaticMarkup(<OmittedOutputNotice omittedLines={3} fullOutputPath={FULL_OUTPUT} links={links} />);
    expect(html).toContain("前面省略 3 行");
    expect(html).not.toContain("<button");
  });
});
