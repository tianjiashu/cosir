import type { ConfigurationScope } from "@/lib/api/configuration-scope";
import type { SkillRootKind } from "@/lib/api/extensions";

/**
 * Skill 目录各身份的称呼与「谁能看到」的说明：卡片标题与被覆盖提示共用这一份文案。
 * 身份只对用户有意义（还有谁能看到、导入落在哪、文件能不能动），对 Agent 平等。
 */
export const SKILL_ROOT_COPY: Record<SkillRootKind, { name: string; audience: string }> = {
  builtin: { name: "cosir 内置", audience: "cosir 自身能力，随应用发布；不能停用，同名 Skill 不会生效" },
  cosir: { name: "cosir 专属", audience: "只有 cosir 使用" },
  shared: { name: "共享", audience: "Codex、Cursor 等工具也读取；cosir 只启停，不改文件" },
};

/** 带作用域的称呼（本工作区 / 系统级 · 身份）：导入冲突弹窗不分页面一律带作用域。 */
export function scopedRootLabel(scope: ConfigurationScope, kind: SkillRootKind): string {
  return `${scope === "workspace" ? "本工作区" : "系统级"} · ${SKILL_ROOT_COPY[kind].name}`;
}
