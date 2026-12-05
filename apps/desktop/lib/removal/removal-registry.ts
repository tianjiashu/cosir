import { frontendLog } from "@/lib/logging/frontend-log";

/** 这个 id 的事实在后端已经不存在了。 */
export type IsGone = (id: number) => boolean;

/**
 * 一个 store 的释放：丢掉 `isGone` 为真的 id 下的全部状态，返回释放了哪些 id。没有可释放的就什么也不写
 * （返回空）——完整清单会周期性到达，空写入会让订阅整表的显示方白白重渲染。
 */
export type Prune = (isGone: IsGone) => readonly number[];

/** 删除事实从哪来：后端点名的删除帧、Session 推送的整表帧、工作区目录的一次成功加载。 */
type RemovalSource = "removed" | "full" | "catalog";

/**
 * 「后端删掉了某类实体（Session / 工作区），前端按它的 id 存放的状态随之释放」的唯一分发点。
 *
 * 每个按 id 存放状态的 store 在自己的模块里 {@link register} 一个 {@link Prune}：自己有哪些桶、怎么判断
 * 键属于哪个 id，只有它自己知道，分发点不认识任何 store。这样删除动作不必点名一串 store（点名清单只认得
 * 界面上看得见的那部分 id，会漏掉委派子会话与未开始的会话，回包丢了更是一项都不释放），新增按 id 存放的
 * store 也不会因为忘了加进清单而泄漏。模块没被加载就不会有状态，所以「加载即登记」不会漏。
 *
 * 删除事实只来自后端的推送或完整清单，两个来源互相兜底：
 * - {@link removed}：后端在删除提交后点名的 id（含委派子会话、未开始的会话）。
 * - {@link reconcile}：一份「全部现存」的清单。id 是 SQLite 自增、不复用，清单读取之后才建的实体 id 一定比
 *   清单里最大的还大，所以「不在清单里且不大于最大 id」就是已删除；空清单无从判断，不清理（之后有了新实体，
 *   它的 id 更大，旧的残留在那时随之释放）。漏掉的删除帧、上次运行留下的持久化偏好都由它收敛。
 *
 * 只是进程内的登记，不跨刷新；不是业务事实。
 */
export class RemovalRegistry {
  private readonly pruners = new Map<string, Prune>();

  constructor(private readonly subject: "session" | "workspace") {}

  /** 登记一个 store 的释放；同名再登记即替换（开发期模块热替换会重新执行登记）。 */
  register(owner: string, prune: Prune): void {
    this.pruners.set(owner, prune);
  }

  /** 后端点名删掉了这些 id。 */
  removed(ids: readonly number[]): void {
    if (ids.length === 0) return;
    const gone = new Set(ids);
    this.dispatch((id) => gone.has(id), "removed", { removedCount: gone.size });
  }

  /** 拿到一份「全部现存」的清单：不在清单里、且不大于清单最大 id 的都已删除。 */
  reconcile(presentIds: Iterable<number>, source: Exclude<RemovalSource, "removed">): void {
    const present = new Set(presentIds);
    if (present.size === 0) return;
    let max = 0;
    for (const id of present) if (id > max) max = id;
    this.dispatch((id) => id <= max && !present.has(id), source, { presentCount: present.size });
  }

  /**
   * 按 id 存放的表里去掉已删除的：没有可去掉的时原样返回同一个对象，调用方据 `released` 是否为空决定写不写。
   * 键是数字 id（JSON 往返后是字符串，这里一并按数字判断）。
   */
  static partition<T>(record: Readonly<Record<number, T>>, isGone: IsGone): { kept: Readonly<Record<number, T>>; released: number[] } {
    const released = Object.keys(record).map(Number).filter(isGone);
    if (released.length === 0) return { kept: record, released };
    const kept: Record<number, T> = { ...record };
    for (const id of released) delete kept[id];
    return { kept, released };
  }

  /** 逐个 store 释放；一个 store 失败只记日志，不挡其他 store，也不打断推送连接。 */
  private dispatch(isGone: IsGone, source: RemovalSource, facts: Record<string, number>): void {
    const released = new Set<number>();
    const owners: string[] = [];
    for (const [owner, prune] of this.pruners) {
      try {
        const ids = prune(isGone);
        if (ids.length === 0) continue;
        owners.push(owner);
        for (const id of ids) released.add(id);
      } catch (error) {
        void frontendLog("ERROR", `${this.subject}_state_release_failed`, "释放已删除实体的前端状态失败", {
          data: { owner, source },
          error,
        });
      }
    }
    if (released.size === 0 && source !== "removed") return;
    void frontendLog("INFO", `${this.subject}_state_released`, "已释放已删除实体的前端状态", {
      data: { source, ...facts, releasedCount: released.size, owners },
    });
  }
}

/** Session 删除后的释放：删除帧与整表帧都由 `useSessionFeed` 交来。 */
export const sessionRemoval = new RemovalRegistry("session");

/** 工作区删除后的释放：工作区目录每次成功加载时由 `useWorkspaceCatalog` 交来。 */
export const workspaceRemoval = new RemovalRegistry("workspace");
