/** 当前选区的归属者交给全应用的两个入口：把它加进输入框，以及此刻为什么不能添加到对话。 */
type SelectionEntry = {
  /** 加进当前会话的输入框（与浮条、Cmd+L 同一个动作）；没有选区或不能加时返回 false。 */
  addToConversation: () => boolean;
  /** 不能添加到对话的原因（来源界面的浮条按 `AddToConversation.unavailableReason` 算出）；能加为 null。 */
  unavailableReason: () => string | null;
};

/**
 * 全应用唯一的「当前待摘录选区」归谁：同一时刻只有一个界面的选区能出浮条、接 Cmd+L。
 *
 * 各选区来源（对话线程、文件阅读器的 DOM 与源码视图、终端阅读器）各有一份 `useTextSelection` 状态，而有的来源
 * 失焦不清选区（源码编辑器只在选区变化时报告），不协调就会留着旧选区：两个浮条同时出现、一次 Cmd+L 加两段摘录。
 * 这里记归属与归属者的入口：来源报告新选区时认领，其余来源收到通知后放弃自己的选区；选区之外的入口
 * （右键菜单的「添加到对话」）经 `addToConversation` 交给当前归属者，与浮条、Cmd+L 同一个动作；
 * 菜单项的禁用态与原因读 `unavailableReason`，与浮条上置灰的按钮同一个说法。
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

  /** 把当前选区加进输入框；没有选区归属者时返回 false。 */
  addToConversation(): boolean {
    return this.entry?.addToConversation() ?? false;
  }

  /** 当前选区为什么不能添加到对话；能加为 null。没有选区时也说明原因，菜单不必另判。 */
  unavailableReason(): string | null {
    return this.entry ? this.entry.unavailableReason() : "没有选中可摘录的文字";
  }

  /** 订阅归属变化；返回退订函数。 */
  subscribe(listener: (owner: symbol) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

export const activeSelection = new ActiveSelection();
