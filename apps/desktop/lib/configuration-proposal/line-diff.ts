/**
 * 文档条目的按行 diff（工作台右栏「只看改动 / 全文」与编辑后重算增删行数共用）。
 *
 * 配置文档（AGENTS.md、提示词、.fileignore）都是几十到几百行，先去掉首尾相同的行，再对中间段做最长公共子序列，
 * 足够快也足够准；不为它引入通用 diff 依赖。中间段超过上限时退化为「整段删除 + 整段新增」，只是不够精细，不会错。
 */
export type DiffLine = { kind: "same" | "add" | "remove"; text: string };
export type DiffRow = DiffLine | { kind: "gap"; count: number };

/** 中间段两边行数之积的上限（约 4MB 的 DP 表）。 */
const LCS_CELL_LIMIT = 1_000_000;

export function lineDiff(before: string, after: string): DiffLine[] {
  const a = splitLines(before);
  const b = splitLines(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head = a.slice(0, start).map((text): DiffLine => ({ kind: "same", text }));
  const tail = a.slice(endA).map((text): DiffLine => ({ kind: "same", text }));
  return [...head, ...middle(a.slice(start, endA), b.slice(start, endB)), ...tail];
}

export function countChanges(lines: readonly DiffLine[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added++;
    else if (line.kind === "remove") removed++;
  }
  return { added, removed };
}

/** 「只看改动」：每处改动前后各留 `context` 行，其余相同的行收成一行「省略 N 行」。 */
export function collapseUnchanged(lines: readonly DiffLine[], context = 2): DiffRow[] {
  const keep = lines.map(() => false);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let i = Math.max(0, index - context); i <= Math.min(lines.length - 1, index + context); i++) keep[i] = true;
  });
  const rows: DiffRow[] = [];
  let skipped = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (skipped) rows.push({ kind: "gap", count: skipped });
      skipped = 0;
      rows.push(line);
    } else skipped++;
  });
  if (skipped) rows.push({ kind: "gap", count: skipped });
  return rows;
}

function splitLines(text: string): string[] {
  return text === "" ? [] : text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

function middle(a: readonly string[], b: readonly string[]): DiffLine[] {
  const removed = a.map((text): DiffLine => ({ kind: "remove", text }));
  const added = b.map((text): DiffLine => ({ kind: "add", text }));
  if (a.length === 0 || b.length === 0 || a.length * b.length > LCS_CELL_LIMIT) return [...removed, ...added];
  const width = b.length + 1;
  // lcs[i][j]：a[i..] 与 b[j..] 的最长公共子序列长度，从后往前填，回溯时从前往后出行。
  const lcs = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] = a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const lines: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { lines.push({ kind: "same", text: a[i] }); i++; j++; }
    else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) lines.push({ kind: "remove", text: a[i++] });
    else lines.push({ kind: "add", text: b[j++] });
  }
  while (i < a.length) lines.push({ kind: "remove", text: a[i++] });
  while (j < b.length) lines.push({ kind: "add", text: b[j++] });
  return lines;
}
