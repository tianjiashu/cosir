/**
 * 对象菜单里的一格：一项动作或一个子菜单。右键菜单、悬停「⋯」下拉菜单都按它渲染（`components/object-actions/
 * object-menu-items`），有哪些项、什么文案只由 `ObjectActions` 产出，渲染层不再各写一份。用不了的项不产出，所以没有「置灰」。
 */
export abstract class ObjectMenuEntry {
  protected constructor(readonly id: string, readonly label: string) {}
}

/** 一项动作。`run` 自己处理失败的提示与日志，渲染层只管调用。 */
export class ObjectAction extends ObjectMenuEntry {
  constructor(id: string, label: string, readonly run: () => void) {
    super(id, label);
  }
}

/** 一个子菜单（复制 ▸、打开方式 ▸）：没有可点的项时不出现，由产出方保证 `actions` 非空。 */
export class ObjectSubmenu extends ObjectMenuEntry {
  constructor(id: string, label: string, readonly actions: readonly ObjectAction[]) {
    super(id, label);
  }
}
