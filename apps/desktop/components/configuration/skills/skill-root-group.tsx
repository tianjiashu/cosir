import { ConfigListSection } from "@/components/configuration/config-list-section";
import { SkillRow } from "@/components/configuration/skills/skill-row";
import type { SkillEntry, SkillGroup } from "@/lib/api/extensions";
import { SKILL_ROOT_COPY } from "@/lib/skills/skill-directory";

const EMPTY_HINTS = {
  cosir: "还没有。用右上角「导入」放进来。",
  shared: "还没有。用 npx skills 或 Codex 等工具装到这里，装好后点「重新扫描」。",
} as const;

/**
 * 页面这一层的一个 Skill 根目录（身份）的一节：标题行由 `ConfigListSection` 给出（称呼、数量、谁能看到、目录位置），
 * 下面是没有分隔线的列表。空目录照样列出，按身份告诉用户往哪放；搜索时只传入命中的条目（没命中的分组整组不渲染）。
 */
export function SkillRootGroup({ group, skills, workspaceId, busy, onToggleSkill }: {
  group: SkillGroup;
  /** 本组要显示的条目（搜索后）。 */
  skills: SkillEntry[];
  workspaceId: number | null;
  busy: boolean;
  onToggleSkill: (entry: SkillEntry) => void;
}) {
  const copy = SKILL_ROOT_COPY[group.kind];

  return (
    <ConfigListSection
      title={copy.name}
      count={group.skills.length}
      info={<>{copy.audience}{group.kind === "cosir" && "；「导入」的 Skill 放在这里"}</>}
      location={group.location}
    >
      {group.skipped.length > 0 && (
        <details className="px-2 text-xs">
          <summary className="text-warning cursor-pointer select-none">{group.skipped.length} 个无法加载</summary>
          <ul className="text-muted-foreground mt-1 space-y-0.5">
            {group.skipped.map((item) => (
              <li key={item.directory}><code>{item.directory}</code>：{item.reason}</li>
            ))}
          </ul>
        </details>
      )}
      {skills.length > 0 ? (
        <ul>
          {skills.map((entry) => (
            <SkillRow
              key={entry.name}
              entry={entry}
              workspaceId={workspaceId}
              busy={busy}
              onToggle={() => onToggleSkill(entry)}
            />
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground px-2 py-1.5 text-xs">
          {EMPTY_HINTS[group.kind]}
        </p>
      )}
    </ConfigListSection>
  );
}
