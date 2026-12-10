/**
 * 对象菜单里的一格：一项动作或一个子菜单。右键菜单、悬停「⋯」下拉菜单都按它渲染（`components/object-actions/
 * object-menu-items`），项、文案与可用条件只由 `ObjectActions` 产出，渲染层不再各写一份。
 */
export abstract class ObjectMenuEntry {
  protected constructor(readonly id: string, readonly label: string) {}
}

/**
 * 一项动作。`run` 自己处理失败的提示与日志，渲染层只管调用。`hint` 是置灰时写在项下方的原因（「添加到对话」不可用时
 * 说明为什么），可用的项不写说明，免得菜单变高。
 */
export class ObjectAction extends ObjectMenuEntry {
  readonly disabled: boolean;
  readonly hint: string | null;

  constructor(id: string, label: string, readonly run: () => void, state: { disabled?: boolean; hint?: string | null } = {}) {
    super(id, label);
    this.disabled = state.disabled ?? false;
    this.hint = this.disabled ? state.hint ?? null : null;
  }
}

/** 一个子菜单（复制 ▸、打开方式 ▸）：没有可点的项时不出现，由产出方保证 `actions` 非空。 */
export class ObjectSubmenu extends ObjectMenuEntry {
  constructor(id: string, label: string, readonly actions: readonly ObjectAction[]) {
    super(id, label);
  }
}
