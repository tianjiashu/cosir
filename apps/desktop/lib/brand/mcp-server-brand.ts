import type { MCPServerConfiguration } from "@/lib/api/extensions";

import { brandForHost, brandForName, type BrandIcon } from "./brand-icons";

/**
 * MCP 服务认得出的品牌（内置品牌表，不联网）；认不出时为 null，调用方画通用的 MCP 图标。按顺序取第一个命中的：
 *
 * 1. 远程服务只看地址的主机名（`mcp.notion.com` → Notion）。不拿路径里的词：Smithery 这类托管平台一个主机下挂着
 *    各家的服务，`server.smithery.ai/@x/github` 并不是 GitHub 自己的服务。
 * 2. 本地服务看启动参数里的包名、镜像名（`@notionhq/notion-mcp-server`、`ghcr.io/github/github-mcp-server`）。参数是网址时
 *    同第 1 条只看主机名：`npx mcp-remote https://server.smithery.ai/@x/github/mcp` 不是 GitHub 的服务。
 * 3. 最后看用户起的服务名（`notion-official`）。
 */
export function mcpServerBrand(config: Pick<MCPServerConfiguration, "name" | "transport" | "url" | "args">): BrandIcon | null {
  if (config.transport !== "stdio") {
    const host = hostOf(config.url);
    const brand = host ? brandForHost(host) : null;
    if (brand) return brand;
  } else {
    for (const arg of config.args) {
      const host = /^https?:\/\//i.test(arg) ? hostOf(arg) : null;
      const brand = host ? brandForHost(host) : brandForName(arg);
      if (brand) return brand;
    }
  }
  return brandForName(config.name);
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname || null;
  } catch {
    return null; // 地址写成变量引用（`${HOST}`）时解析不出主机
  }
}
