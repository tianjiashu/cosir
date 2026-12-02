import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { WebPageIcon } from "@/components/links/link-target-icon";
import { brandForHost, brandForName, brandIconPath } from "@/lib/brand/brand-icons";

describe("brandIconPath", () => {
  it("matches a registered domain and its subdomains, not lookalikes", () => {
    expect(brandIconPath("github.com")).toBeTruthy();
    expect(brandIconPath("gist.github.com")).toBe(brandIconPath("github.com"));
    expect(brandIconPath("notgithub.com")).toBeNull();
    expect(brandIconPath("github.com.evil.io")).toBeNull();
  });
});

describe("WebPageIcon", () => {
  // 目的：渲染链接不联网；潜在缺陷：模型写的主机名一显示就被请求 favicon。
  it("draws every link icon offline, with no image to fetch", () => {
    for (const url of ["https://github.com/a", "https://unknown.example", "http://localhost:3000", "http://10.0.0.8", "mailto:a@b.c", "about:blank"]) {
      const html = renderToStaticMarkup(<WebPageIcon url={url} />);
      expect(html).toContain("<svg");
      expect(html).not.toContain("<img");
    }
  });
});

describe("brandForName / brandForHost", () => {
  // 目的：MCP 服务按包名、服务名里的词认品牌；潜在缺陷：子串误认（notion 认进 notionary），或运行器名把所有服务认成 npm。
  it("matches whole words only, and runner names are not brands", () => {
    expect(brandForName("@notionhq/notion-mcp-server")?.title).toBe("Notion");
    expect(brandForName("notionary-mcp")).toBeNull();
    expect(brandForName("npm")).toBeNull();
    expect(brandForName("pypi-server")).toBeNull();
  });

  it("knows the MCP endpoints of common vendors by host", () => {
    expect(brandForHost("mcp.notion.com")?.title).toBe("Notion");
    expect(brandForHost("api.githubcopilot.com")?.title).toBe("GitHub");
    expect(brandForHost("mcp.linear.app")?.title).toBe("Linear");
    expect(brandForHost("server.smithery.ai")).toBeNull();
  });
});

describe("brand table rules", () => {
  // 目的：只认确切的注册域名；潜在缺陷：按域名里的某一段认，pantheon.ad、render.ai 被画成同名品牌。
  it("recognises vendors by their exact registered domain only", () => {
    expect(brandForHost("mcp.railway.com")?.title).toBe("Railway");
    expect(brandForHost("mcp.neon.tech")?.title).toBe("Neon");
    expect(brandForHost("api.render.com")?.title).toBe("Render");
    expect(brandForHost("api.render.ai")).toBeNull();
    expect(brandForHost("mcp.pantheon.ad")).toBeNull();
  });

  // 潜在缺陷：替用户托管应用的域名被认成平台本身，别人的应用顶着 Railway、Docker 的图标。
  it("does not brand apps and images hosted for users", () => {
    expect(brandForHost("my-app-production.up.railway.app")).toBeNull();
    expect(brandForHost("agoclnqfyinwjxdmjnns.supabase.co")).toBeNull();
    expect(brandForHost("mcp.supabase.com")?.title).toBe("Supabase");
    expect(brandForHost("docker.io")).toBeNull();
    expect(brandForName("docker.io/n24q02m/notion:latest")?.title).toBe("Notion");
  });

  // 潜在缺陷：日常词作包名时被误认成品牌（zoom-in、make-mcp）。
  it("does not take everyday words in package names as brands", () => {
    for (const name of ["zoom-in", "make-mcp", "box-shadow-mcp", "render-markdown", "framer-motion", "resend-email-helper", "claude-code-mcp"]) {
      expect(brandForName(name), name).toBeNull();
    }
    expect(brandForName("@neondatabase/mcp-server-neon")?.title).toBe("Neon");
    expect(brandForName("mcp-server-kubernetes")?.title).toBe("Kubernetes");
    expect(brandForName("@benborla29/mcp-server-mysql")?.title).toBe("MySQL");
  });
});
