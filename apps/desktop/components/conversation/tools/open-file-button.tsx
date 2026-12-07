import { useOpenLink } from "@/components/links/use-open-link";
import { useReachableTarget } from "@/components/links/use-reachable-target";
import type { LineRange } from "@/lib/links/resolve-link";
import { CallOpenButton } from "./call-open-button";

/**
 * 调用行尾的「打开」：打开这次调用涉及的文件（读取、改动），`lines` 给出时选中这段行。工作区内的进文件浏览器，
 * 工作区外的（工具允许读工作区外的绝对路径与 `~` 路径）进本机标签，去向规则只在 `resolveToolPath`。
 *
 * 放在行外的 `actions` 而不是让路径本身可点：行有详情时整行是按钮，里面再放按钮会嵌套、一次点击同时
 * 打开文件又展开详情。没有活动工作区、路径无处可去或点过确认不存在时不渲染，不给点了没反应的入口。
 */
export function OpenFileButton({ path, lines }: { path: string; lines?: LineRange; }) {
  const links = useOpenLink("tool");
  const target = useReachableTarget(links.resolveToolPath(path, lines), links.fileScope);
  if (target === null) return null;
  return <CallOpenButton label={`在文件浏览器打开 ${target.path}`} onClick={() => links.open(target)} contextTarget={{ kind: "link", target }} />;
}
