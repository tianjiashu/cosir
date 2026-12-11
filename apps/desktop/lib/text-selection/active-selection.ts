/** 当前选区的归属者交给选区之外的入口（右键菜单）：能不能摘录，以及打开批注框。 */
type SelectionEntry = {
  /** 打开这段选区的批注框（与浮条、⌘L 同一个动作）；没有选区或摘录不了时返回 false。 */
  startAnnotation: () => boolean;
  /** 此刻能不能摘录，与浮条上有没有「摘录」同一个判断。 */
  canQuote: () => boolean;
};

/**
 * 全应用唯一的「当前待摘录选区」归谁：同一时刻只有一个界面的选区能出浮条、接 ⌘L。
 *
 * 各选区来源（对话线程、文件阅读器的 DOM 与源码视图、终端阅读器）各有一份 `useTextSelection` 状态，而有的来源
 * 失焦不清选区（源码编辑器只在选区变化时报告），不协调就会留着旧选区：两个浮条同时出现、一次 ⌘L 打开两个批注框。
 * 这里记归属与归属者的入口：来源报告新选区时认领，其余来源收到通知后放弃自己的选区；右键菜单的「摘录」经这里交给
 * 当前归属者，能不能摘录也由它说。
 */
class ActiveSelection {
  private owner: symbol | null = null;
  private entry: SelectionEntry | null = null;
  private readonly listeners = new Set<(owner: symbol) => void>();

  /** `owner` 报告了新选区：成为唯一的当前选区，通知其余来源。 */
  claim(owner: symbol, entry: SelectionEntry): void {
    this.entry = entry;
    if (this.owner === owner) return;
    this.owner = owner;
    for (const listener of this.listeners) listener(owner);
  }

  /** 来源卸载或选区消失时交还归属（不是它的就不动）。 */
  release(owner: symbol): void {
    if (this.owner !== owner) return;
    this.owner = null;
    this.entry = null;
  }

  /** 打开当前选区的批注框；没有选区归属者或摘录不了时返回 false。 */
  startAnnotation(): boolean {
    return this.entry?.startAnnotation() ?? false;
  }

  /** 当前选区能不能摘录；没有选区归属者时不能。 */
  canQuote(): boolean {
    return this.entry?.canQuote() ?? false;
  }

  /** 订阅归属变化；返回退订函数。 */
  subscribe(listener: (owner: symbol) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const activeSelection = new ActiveSelection();
