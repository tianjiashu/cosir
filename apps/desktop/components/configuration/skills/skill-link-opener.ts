import { useMemo } from "react";

import { useWebOnlyLinkOpener, type LinkOpener } from "@/components/links/use-open-link";
import type { SkillDetail } from "@/lib/api/extensions";
import { inlineCodeLink, resolveLink, type LinkTarget } from "@/lib/links/resolve-link";
import { baseName } from "@/lib/files/file-name";

/**
 * Skill 详情页的打开方式：Skill 说明里的相对路径指向它自己的配套文件（`scripts/`、`references/`），
 * 点了在右侧阅读区打开、在文件树里展开到它；网页与页内锚点照常交给只认网页的打开器（外部地址先确认）。
 *
 * 根是 Skill 目录，解析规则沿用 `resolveLink`（越出目录的路径不可点）。只认文件清单里存在、能预览的文件：
 * 写错的路径与二进制文件渲染为纯文本，不给点了打不开的入口。行内代码里只有文件名时，Skill 里恰好一个
 * 同名文件才认。
 */
export function useSkillLinkOpener(skill: SkillDetail, openFile: (path: string) => void): LinkOpener {
  const web = useWebOnlyLinkOpener("configuration");
  return useMemo(() => {
    const readable = skill.files.filter((file) => !file.binary).map((file) => file.path);
    const base = { workspaceRoot: skill.directory };
    const inSkill = (target: LinkTarget | null): LinkTarget | null => {
      if (target?.kind === "workspace") return !target.directory && readable.includes(target.path) ? target : null;
      if (target?.kind === "filename-search") {
        const matches = readable.filter((path) => baseName(path) === target.query);
        return matches.length === 1 ? { kind: "workspace", path: matches[0], directory: false } : null;
      }
      // Skill 目录外的本机网页与本机文件不属于这个 Skill：配置页没有右侧面板，按纯文本显示。
      return target?.kind === "page" || target?.kind === "local-path" ? null : target;
    };
    return {
      workspaceRoot: skill.directory,
      // Skill 自己的文件按 Skill 目录解析、打开不先确认存在，不参与「已确认不存在」。
      fileScope: null,
      knownMissing: () => false,
      resolve: (href, documentDir) => inSkill(resolveLink(href, { ...base, documentDir })),
      resolveCode: (text, documentDir) => inSkill(inlineCodeLink(text, { ...base, documentDir })),
      resolveDeliverable: web.resolveDeliverable,
      resolveToolPath: () => null,
      describe: (target) => (target.kind === "workspace" ? `打开 ${target.path}` : web.describe(target)),
      open: (target, origin) => {
        if (target.kind === "workspace") openFile(target.path);
        else web.open(target, origin);
      },
      canOpenInBrowser: web.canOpenInBrowser,
      openWebIn: web.openWebIn,
    };
  }, [skill, openFile, web]);
}
