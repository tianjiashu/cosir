/**
 * 从本回合起点算起的累计差异：起点是这个文件在本回合里第一次被改之前的内容，与第几次操作无关。
 * `patch` 为 null 表示净差异超出展示上限，没有 diff 可看。
 */
export type NetChange = Readonly<{
  patch: string | null;
  insertions: number;
  deletions: number;
}>;

/** 一次工具调用的文件操作；index 保留原始操作序号，同一文件的多次修改不能合并。 */
export type FileChange = Readonly<{
  index: number;
  /** 文件身份（后端解析后的绝对路径）：模型写成相对、绝对两种路径也是同一个文件。 */
  absolutePath: string;
  /** 相对工作区根的路径；工作区外（如会话临时目录）为 null，改动卡据此只收工作区里的文件。 */
  workspacePath: string | null;
  /** 显示与打开用的路径：工作区内取相对路径，否则取绝对路径。 */
  path: string;
  status: "added" | "modified";
  patch: string | null;
  insertions: number;
  deletions: number;
  /** 这一次操作之后的净变化；改动卡取每个文件最后一次操作的这一份。 */
  net: NetChange;
}>;

const cache = new WeakMap<readonly unknown[], readonly FileChange[]>();
const EMPTY: readonly FileChange[] = [];
const count = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

/**
 * 净变化的两种「没给 patch」含义不同，在这里一次解释清楚，下游只看到规范化的 `NetChange`：
 * 缺 `patch` 键是「这是本回合第一次改它，净差异就是这次的 patch」，后端不重复下发；
 * `patch: null` 是「净差异超出展示上限」。整个 `net` 缺失（起点已被淘汰）同样按本次即净变化算。
 */
function readNetChange(value: unknown, own: NetChange): NetChange {
  if (!value || typeof value !== "object") return own;
  const net = value as Record<string, unknown>;
  return {
    patch: "patch" in net ? (typeof net.patch === "string" ? net.patch : null) : own.patch,
    insertions: count(net.insertions),
    deletions: count(net.deletions),
  };
}

/**
 * file-changes 展示载荷唯一解释边界：忽略没有文件身份（`absolutePath`）的条目，统一状态与计数。
 * Transport 按路径不可变更新；按原 changes 数组缓存，使汇总和过程详情共用同一操作对象。
 */
export function readFileChanges(value: unknown): readonly FileChange[] {
  if (!Array.isArray(value)) return EMPTY;
  const cached = cache.get(value);
  if (cached) return cached;
  const changes: FileChange[] = [];
  value.forEach((item: unknown, index) => {
    if (!item || typeof item !== "object" || !("absolutePath" in item) || typeof item.absolutePath !== "string") return;
    const change = item as Record<string, unknown>;
    const workspacePath = typeof change.workspacePath === "string" ? change.workspacePath : null;
    const own: NetChange = {
      patch: typeof change.patch === "string" ? change.patch : null,
      insertions: count(change.insertions), deletions: count(change.deletions),
    };
    changes.push({
      index, absolutePath: item.absolutePath, workspacePath, path: workspacePath ?? item.absolutePath,
      status: change.status === "added" ? "added" : "modified",
      ...own,
      net: readNetChange(change.net, own),
    });
  });
  cache.set(value, changes);
  return changes;
}
