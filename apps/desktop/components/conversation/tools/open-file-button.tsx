import type { LineRange } from "@/lib/links/resolve-link";
import { CallOpenButton } from "./call-open-button";
import { useToolFileTarget } from "./tool-file-link";

/**
 * 调用行尾的「打开」：打开这次调用涉及的文件（读取、改动），`lines` 给出时选中这段行。去向与可达性见 `useToolFileTarget`。
 *
 * 放在行外的 `actions` 而不是让路径本身可点：行有详情时整行是按钮，里面再放按钮会嵌套、一次点击同时
 * 打开文件又展开详情。没有活动工作区、路径无处可去或点过确认不存在时不渲染，不给点了没反应的入口。
 */
export function OpenFileButton({ path, lines }: { path: string; lines?: LineRange; }) {
  const { links, target } = useToolFileTarget(path, lines);
  if (target === null) return null;
  return <CallOpenButton label={`在文件浏览器打开 ${target.path}`} onClick={() => links.open(target)} objectTarget={{ kind: "link", target }} />;
}
