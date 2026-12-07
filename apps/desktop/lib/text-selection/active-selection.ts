/**
 * 全应用唯一的「当前待摘录选区」归谁：同一时刻只有一个界面的选区能出浮条、接 Cmd+L。
 *
 * 各选区来源（对话线程、文件阅读器的 DOM 与源码视图、终端阅读器）各有一份 `useTextSelection` 状态，而有的来源
 * 失焦不清选区（源码编辑器只在选区变化时报告），不协调就会留着旧选区：两个浮条同时出现、一次 Cmd+L 打开两个评论框。
 * 这里只记归属：来源报告新选区时认领，其余来源收到通知后放弃自己未打开评论框的选区。
 */
class ActiveSelection {
  private owner: symbol | null = null;
  private readonly listeners = new Set<(owner: symbol) => void>();

  /** `owner` 报告了新选区：成为唯一的当前选区，通知其余来源。 */
  claim(owner: symbol): void {
    if (this.owner === owner) return;
    this.owner = owner;
    for (const listener of this.listeners) listener(owner);
  }

  /** 来源卸载或选区消失时交还归属（不是它的就不动）。 */
  release(owner: symbol): void {
    if (this.owner === owner) this.owner = null;
  }

  /** 订阅归属变化；返回退订函数。 */
  subscribe(listener: (owner: symbol) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const activeSelection = new ActiveSelection();
