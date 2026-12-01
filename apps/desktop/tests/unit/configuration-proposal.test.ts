import { beforeEach, describe, expect, it } from "vitest";

import type { TransportConfigurationOutcome } from "@/lib/assistant/contract";
import { collapseUnchanged, countChanges, lineDiff } from "@/lib/configuration-proposal/line-diff";
import { applyBlocker, applyRequestItems, missingSecrets, outcomeSummary, proposalCardState } from "@/lib/configuration-proposal/proposal-card-state";
import {
  EMPTY_PROPOSAL_DRAFT, forgetProposalDrafts, forgetProposalSecrets, readProposalDraft, setItemChecked, setItemPayload, setSecretReplacing,
  setSecretValue, useProposalDraftStore,
} from "@/lib/configuration-proposal/proposal-draft-store";
import { githubProposal } from "./configuration-proposal-fixtures";

const applied = (items: TransportConfigurationOutcome["items"], state: TransportConfigurationOutcome["state"] = "applied"): TransportConfigurationOutcome => ({ state, items, restorable: true });
const itemOutcome = (id: string, overrides: Partial<TransportConfigurationOutcome["items"][number]> = {}) => ({
  id, result: "applied" as const, verification: "verified" as const, message: null, edited_fields: [], ...overrides,
});

describe("提议卡形态只由后端事实与命令在途推出", () => {
  it("没有结局：等你决定；应用在途：应用中", () => {
    expect(proposalCardState({ outcome: undefined, inherited: false, inFlight: false })).toEqual({ kind: "pending" });
    expect(proposalCardState({ outcome: undefined, inherited: false, inFlight: true })).toEqual({ kind: "applying" });
  });

  it("待登录：差一步，完成在途时回到应用中", () => {
    const outcome = applied([itemOutcome("i1", { verification: "needs_login" })], "needs_login");
    expect(proposalCardState({ outcome, inherited: false, inFlight: false })).toEqual({ kind: "needs_login" });
    expect(proposalCardState({ outcome, inherited: false, inFlight: true })).toEqual({ kind: "applying" });
  });

  it("已应用：失败、验证失败与过期计为问题，跳过与成功不算", () => {
    const outcome = applied([
      itemOutcome("i1"),
      itemOutcome("i2", { result: "failed", verification: null }),
      itemOutcome("i3", { verification: "failed" }),
      itemOutcome("i4", { result: "stale", verification: null }),
      itemOutcome("i5", { result: "skipped", verification: null }),
    ]);
    expect(proposalCardState({ outcome, inherited: false, inFlight: false })).toEqual({ kind: "applied", problems: 3 });
  });

  it("放弃、取代、还原只留痕迹；继承来的优先显示为来源会话的痕迹，不看结局", () => {
    expect(proposalCardState({ outcome: applied([], "dismissed"), inherited: false, inFlight: false })).toEqual({ kind: "trace", label: "已放弃" });
    expect(proposalCardState({ outcome: applied([], "superseded"), inherited: false, inFlight: false })).toEqual({ kind: "trace", label: "已被新的提议取代" });
    expect(proposalCardState({ outcome: applied([], "restored"), inherited: false, inFlight: false })).toEqual({ kind: "trace", label: "已还原" });
    expect(proposalCardState({ outcome: applied([itemOutcome("i1")]), inherited: true, inFlight: false })).toEqual({ kind: "inherited" });
  });

  it("摘要：单项验证通过时用它的说明，多项全部验证通过写「已验证」", () => {
    expect(outcomeSummary(applied([itemOutcome("i1", { message: "已连接 · 26 个工具" })]))).toBe("1 项 · 已连接 · 26 个工具");
    expect(outcomeSummary(applied([itemOutcome("i1"), itemOutcome("i2")]))).toBe("2 项 · 已验证");
    expect(outcomeSummary(applied([itemOutcome("i1"), itemOutcome("i2", { verification: null })]))).toBe("2 项");
  });
});

describe("应用门槛与请求体", () => {
  beforeEach(() => useProposalDraftStore.setState({ sessions: {} }));

  it("引用到的密钥没填时主按钮禁用并说明；已有值的槽默认沿用，不算缺", () => {
    const proposal = githubProposal();
    expect(missingSecrets(proposal, EMPTY_PROPOSAL_DRAFT).map((slot) => slot.id)).toEqual(["s1"]);
    expect(applyBlocker(proposal, EMPTY_PROPOSAL_DRAFT)).toBe("还需要填写：GitHub 个人访问令牌");
    setSecretValue(9, "c1", "s1", "  ");
    expect(applyBlocker(proposal, readProposalDraft(9, "c1"))).not.toBeNull();
    setSecretValue(9, "c1", "s1", "ghp_secret");
    expect(applyBlocker(proposal, readProposalDraft(9, "c1"))).toBeNull();
  });

  it("选了替换已有值就要填新值；改回沿用丢掉填了一半的值", () => {
    const proposal = githubProposal();
    setSecretValue(9, "c1", "s1", "ghp_secret");
    setSecretReplacing(9, "c1", "s2", true);
    expect(applyBlocker(proposal, readProposalDraft(9, "c1"))).toBe("还需要填写：Notion 令牌");
    setSecretValue(9, "c1", "s2", "half");
    setSecretReplacing(9, "c1", "s2", false);
    expect(readProposalDraft(9, "c1").secrets).toEqual({ s1: "ghp_secret" });
    expect(applyBlocker(proposal, readProposalDraft(9, "c1"))).toBeNull();
  });

  it("取消勾选引用密钥的条目后不再要求它；一项都不选时不能应用", () => {
    const proposal = githubProposal();
    setItemChecked(9, "c1", "i1", false);
    expect(applyBlocker(proposal, readProposalDraft(9, "c1"))).toBeNull();
    setItemChecked(9, "c1", "i2", false);
    expect(applyBlocker(proposal, readProposalDraft(9, "c1"))).toBe("至少选一项");
  });

  it("请求体只含勾选的条目，没改的 payload 为 null；只带这次需要且填了的密钥", () => {
    const proposal = githubProposal();
    setSecretValue(9, "c1", "s1", "ghp_secret");
    const edited = { ...proposal.items[1].payload, after: "新内容\n" };
    setItemPayload(9, "c1", "i2", edited);
    expect(applyRequestItems(proposal, readProposalDraft(9, "c1"))).toEqual({
      items: [{ id: "i1", payload: null }, { id: "i2", payload: edited }],
      secrets: { s1: "ghp_secret" },
    });
    setItemChecked(9, "c1", "i1", false);
    expect(applyRequestItems(proposal, readProposalDraft(9, "c1"))).toEqual({ items: [{ id: "i2", payload: edited }], secrets: {} });
  });

  it("改回原值撤掉这一项的修改；应用受理后丢掉密钥；删除 Session 丢掉整份草稿", () => {
    setItemPayload(9, "c1", "i2", { after: "x" });
    setItemPayload(9, "c1", "i2", null);
    expect(readProposalDraft(9, "c1").payloads).toEqual({});
    setSecretValue(9, "c1", "s1", "ghp_secret");
    forgetProposalSecrets(9, "c1");
    expect(readProposalDraft(9, "c1").secrets).toEqual({});
    setItemChecked(9, "c1", "i1", false);
    forgetProposalDrafts([9]);
    expect(readProposalDraft(9, "c1")).toBe(EMPTY_PROPOSAL_DRAFT);
  });
});

describe("文档按行 diff", () => {
  it("找出增删行并能重算增删行数", () => {
    const lines = lineDiff("a\nb\nc\n", "a\nB\nc\nd\n");
    expect(lines.map((line) => `${line.kind}:${line.text}`)).toEqual(["same:a", "remove:b", "add:B", "same:c", "add:d"]);
    expect(countChanges(lines)).toEqual({ added: 2, removed: 1 });
  });

  it("只看改动时把远离改动的相同行收成一行省略", () => {
    const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const after = before.replace("line 10", "LINE 10");
    const rows = collapseUnchanged(lineDiff(before, after));
    expect(rows[0]).toEqual({ kind: "gap", count: 8 });
    expect(rows.at(-1)).toEqual({ kind: "gap", count: 7 });
    expect(rows.filter((row) => row.kind !== "gap")).toHaveLength(6);
  });
});
