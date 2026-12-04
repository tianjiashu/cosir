import { describe, expect, it } from "vitest";

import { BrowserDockTab, WorkspaceFilesDockTab } from "@/lib/dock/dock-tab";
import { neighborAfterRemoval, projectDockKeys } from "@/lib/dock/dock-tab-projection";

const FILES = WorkspaceFilesDockTab.KEY;
const web = BrowserDockTab.keyOf;

describe("projectDockKeys", () => {
  it("已不在镜像里的网页略过，非网页标签保留", () => {
    expect(projectDockKeys([web("t1"), FILES, web("t2")], ["t2"])).toEqual([FILES, web("t2")]);
  });

  it("镜像里新出现的网页按宿主顺序追加到末尾", () => {
    expect(projectDockKeys([FILES, web("t2")], ["t3", "t2", "t1"])).toEqual([FILES, web("t2"), web("t3"), web("t1")]);
  });

  it("没有变化时返回同序副本，不是原数组", () => {
    const order = [web("t1"), FILES];
    const projected = projectDockKeys(order, ["t1"]);
    expect(projected).toEqual(order);
    expect(projected).not.toBe(order);
  });

  it("略过与追加同时发生", () => {
    expect(projectDockKeys([web("t1"), FILES], ["t2"])).toEqual([FILES, web("t2")]);
  });
});

describe("neighborAfterRemoval", () => {
  it("取原位置的下一个，末尾时取上一个", () => {
    expect(neighborAfterRemoval(["a", "b", "c"], "b")).toBe("c");
    expect(neighborAfterRemoval(["a", "b", "c"], "c")).toBe("b");
    expect(neighborAfterRemoval(["a", "b", "c"], "a")).toBe("b");
  });

  it("拿掉后为空时为 null（选择页）", () => {
    expect(neighborAfterRemoval(["a"], "a")).toBeNull();
    expect(neighborAfterRemoval([], "a")).toBeNull();
  });

  it("不在列表里时回落到最后一个", () => {
    expect(neighborAfterRemoval(["a", "b"], "z")).toBe("b");
  });
});
