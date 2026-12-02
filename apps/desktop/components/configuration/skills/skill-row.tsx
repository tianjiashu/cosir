import { Link } from "react-router-dom";

import { SkillBadges, SkillWarnings } from "@/components/configuration/skills/skill-badges";
import { skillDetailPath } from "@/components/configuration/configuration-tabs";
import { SKILL_ROOT_COPY } from "@/lib/skills/skill-directory";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { SkillEntry } from "@/lib/api/extensions";
import { cn } from "@/lib/utils";

/**
 * Skills 页的一行：名称 · 一行描述 · 特征徽标 · 开关或处境说明。没有分隔线，悬停才出现浅底色；
 * 停用与被覆盖的行整行变灰，一眼分出哪些 Agent 用不到。
 *
 * 只有生效的条目能进详情、能启停：详情与停用名单都按名称寻址，对被覆盖的条目操作，落到的会是生效的
 * 同名 Skill。
 */
export function SkillRow({ entry, workspaceId, busy, onToggle }: {
  entry: SkillEntry;
  workspaceId: number | null;
  busy: boolean;
  onToggle: () => void;
}) {
  const effective = entry.standing === "effective";
  return (
    <li className={cn("hover:bg-muted/50 flex items-center gap-3 rounded-md px-2 py-1.5", (!effective || !entry.enabled) && "text-muted-foreground")}>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2">
          {effective ? (
            <Link to={skillDetailPath(workspaceId, entry.name)} className={cn("focus-ring shrink-0 truncate rounded-sm text-sm hover:underline", entry.enabled && "text-foreground font-medium")}>{entry.name}</Link>
          ) : (
            <span className="shrink-0 truncate text-sm">{entry.name}</span>
          )}
          <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs" title={entry.description}>{entry.description}</span>
          <SkillBadges skill={entry} />
        </div>
        <SkillWarnings warnings={entry.warnings} />
      </div>
      <div className="flex shrink-0 justify-end text-xs">
        {entry.shadowed_by === "builtin" ? (
          // 内置是 cosir 自身能力，没有详情页：只说明这一份不会生效。
          <Tooltip>
            <TooltipTrigger className="focus-ring rounded-sm">不会生效</TooltipTrigger>
            <TooltipContent>与 cosir 内置 Skill 同名，Agent 用的是内置的那份；要用这一份请改名</TooltipContent>
          </Tooltip>
        ) : entry.standing === "shadowed" ? (
          // 详情按名称落到生效的那条，所以链接直接通向覆盖它的 Skill；被谁覆盖放进提示，行上只留短标签。
          <Tooltip>
            <TooltipTrigger render={<Link to={skillDetailPath(workspaceId, entry.name)} />} className="focus-ring rounded-sm hover:underline">已被覆盖</TooltipTrigger>
            <TooltipContent>被「{SKILL_ROOT_COPY[entry.shadowed_by ?? entry.kind].name}」的同名 Skill 覆盖，点击查看生效的那份</TooltipContent>
          </Tooltip>
        ) : (
          <Switch size="sm" checked={entry.enabled} aria-label={`${entry.enabled ? "停用" : "启用"} Skill ${entry.name}`} disabled={busy} onClick={onToggle} />
        )}
      </div>
    </li>
  );
}
