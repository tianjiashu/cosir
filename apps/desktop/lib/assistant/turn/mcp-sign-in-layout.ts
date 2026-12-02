import type { TransportMCPSignIn, TransportMessagePart } from "../contract";

/** 回合里需要登录的一个 MCP 服务：第一次因它失败的调用位置与服务身份。 */
export type MCPSignInEntry = { index: number; target: TransportMCPSignIn };

/**
 * 一个回合里因需要登录而失败的 MCP 调用（part 的 `mcpSignIn`，后端事实），按服务去重、按首次出现排列，合成回复下方的
 * 一张需要登录卡。只收集「哪些服务」，按钮看服务此刻的状态（卡片读配置页同一个服务查询），所以这里不随登录变化。
 * 上一版条目没变时整份沿用，卡片据此不必重渲。
 */
export function collectMCPSignIns(parts: readonly TransportMessagePart[], previous: readonly MCPSignInEntry[] = []): readonly MCPSignInEntry[] {
  const seen = new Set<string>();
  const entries: MCPSignInEntry[] = [];
  parts.forEach((part, index) => {
    if (part.type !== "tool-call" || !part.mcpSignIn) return;
    const key = mcpSignInKey(part.mcpSignIn);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({ index, target: part.mcpSignIn });
  });
  const same = previous.length === entries.length
    && entries.every((entry, i) => entry.index === previous[i].index && mcpSignInKey(entry.target) === mcpSignInKey(previous[i].target));
  return same ? previous : entries;
}

export function mcpSignInKey(target: TransportMCPSignIn): string {
  return `${target.scope}:${target.server}`;
}
