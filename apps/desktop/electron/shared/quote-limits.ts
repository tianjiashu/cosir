/**
 * 摘录的长度上限：单条原文，与一条消息里全部摘录的原文合计。超了就不收、不截断——截掉的部分用户看不见，会以为整段都给了
 * 模型。入口据此不给「摘录」：渲染进程的选区，与宿主里网页的右键菜单，所以放在两边共用的 `shared/`。与后端
 * `QuoteCapsule` 同值（跨语言用例 `limits` 守着），后端在发送时最终裁决。
 */
export const QUOTE_TEXT_MAX = 8_000;
export const QUOTE_TOTAL_MAX = 20_000;

/** 按上限计的字数：一个字符算一个（emoji 也是），与后端 Python 的 `len` 同一种数法；JS 的 `length` 会把 emoji 算成两个。 */
export function quoteLength(text: string): number {
  return Array.from(text).length;
}
