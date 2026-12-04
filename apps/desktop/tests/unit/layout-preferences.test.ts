import { describe, expect, it } from "vitest";

import {
  DOCK_WIDTH,
  normalizeLayoutPreferences,
  SIDEBAR_WIDTH,
  TERMINAL_PANEL_HEIGHT,
  useLayoutPreferences,
} from "@/lib/layout/preferences";

const DEFAULTS = {
  sidebarCollapsed: false,
  sidebarWidth: SIDEBAR_WIDTH.default,
  terminalPanelHeight: TERMINAL_PANEL_HEIGHT.default,
  dockWidth: DOCK_WIDTH.default,
};

describe("界面尺寸偏好", () => {
  it("缺失或非法时用默认值", () => {
    expect(normalizeLayoutPreferences(undefined)).toEqual(DEFAULTS);
    expect(normalizeLayoutPreferences("broken")).toEqual(DEFAULTS);
    expect(normalizeLayoutPreferences({
      sidebarCollapsed: "true",
      sidebarWidth: "300",
      terminalPanelHeight: Number.NaN,
      dockWidth: Number.POSITIVE_INFINITY,
    })).toEqual(DEFAULTS);
    expect(normalizeLayoutPreferences({ dockWidth: "wide" })).toEqual(DEFAULTS);
  });

  it("旧的按面板宽度 dockWidths 不再读取", () => {
    expect(normalizeLayoutPreferences({ dockWidths: { browser: 900 } })).toEqual(DEFAULTS);
  });

  it("数值限幅到各自范围并取整，终端高度只保底下限", () => {
    expect(normalizeLayoutPreferences({
      sidebarCollapsed: true,
      sidebarWidth: 10,
      terminalPanelHeight: 50,
      dockWidth: 5000,
    })).toEqual({ sidebarCollapsed: true, sidebarWidth: 240, terminalPanelHeight: 192, dockWidth: DOCK_WIDTH.max });
    expect(normalizeLayoutPreferences({ dockWidth: 100 })).toMatchObject({ dockWidth: DOCK_WIDTH.min });
    expect(normalizeLayoutPreferences({ sidebarWidth: 999, terminalPanelHeight: 2000.4, dockWidth: 757 }))
      .toMatchObject({ sidebarWidth: 420, terminalPanelHeight: 2000, dockWidth: 757 });
  });

  it("setter 同样限幅", () => {
    const store = useLayoutPreferences.getState();
    store.setSidebarWidth(1000);
    store.setTerminalPanelHeight(10);
    store.setDockWidth(100);
    expect(useLayoutPreferences.getState()).toMatchObject({ sidebarWidth: 420, terminalPanelHeight: 192, dockWidth: DOCK_WIDTH.min });
    store.setDockWidth(600.2);
    expect(useLayoutPreferences.getState().dockWidth).toBe(600);
  });
});
