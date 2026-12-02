import type { ConfigurationProposal } from "@/lib/configuration-proposal/proposal-display";

/** 设计稿 S1 的提议：GitHub MCP（引用 `${GITHUB_TOKEN}`）+ 一份 AGENTS.md 修改 + 一个已有值、没有条目引用的密钥槽。 */
export function githubProposal(): ConfigurationProposal {
  return {
    kind: "configuration-proposal",
    title: "接入 GitHub MCP",
    items: [
      {
        id: "i1", type: "mcp_server", action: "add", scope: "system", target: "github",
        payload: {
          config: { name: "github", transport: "streamable_http", command: "", args: [], env: {}, url: "https://api.githubcopilot.com/mcp/", headers: { Authorization: "Bearer ${GITHUB_TOKEN}" }, oauth: null, enabled: true },
          replaces: null,
        },
        preview: {},
        secret_slots: ["s1"],
      },
      {
        id: "i2", type: "document", action: "modify", scope: "workspace", target: "AGENTS.md",
        payload: { document: "workspace_instructions", after: "## 开发约定\n- 提交前运行 pnpm test\n- 提交信息用中文\n" },
        preview: { before: "## 开发约定\n- 提交前跑一次测试\n", added: 2, removed: 1 },
        secret_slots: [],
      },
    ],
    secrets: [
      { id: "s1", label: "GitHub 个人访问令牌", hint: "需要 repo、read:org 权限", help_url: "https://github.com/settings/tokens", variable: "GITHUB_TOKEN", configured: false },
      { id: "s2", label: "Notion 令牌", hint: null, help_url: null, variable: "NOTION_TOKEN", configured: true },
    ],
  };
}
