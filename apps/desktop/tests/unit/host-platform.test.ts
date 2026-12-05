import { describe, expect, it } from "vitest";

import { HostPlatform } from "@/electron/shared/host-platform";
import { playwrightKeys } from "@/electron/shared/key-names";
import PLATFORM_FACTS from "@/electron/shared/host-platform/platform-facts.json";

const mac = HostPlatform.of("darwin");
const windows = HostPlatform.of("win32");
const linux = HostPlatform.of("linux");

describe("HostPlatform", () => {
  it("unknown platforms fall back to Linux", () => {
    expect(HostPlatform.of("freebsd")).toBe(linux);
  });

  // 潜在缺陷：手写 `metaKey || ctrlKey` 在 macOS 上把 Ctrl+点击（系统的右键）也当成「切换这一项」。
  it("primaryModifierHeld only accepts the platform's own primary modifier", () => {
    expect(mac.primaryModifierHeld({ metaKey: true, ctrlKey: false })).toBe(true);
    expect(mac.primaryModifierHeld({ metaKey: false, ctrlKey: true })).toBe(false);
    expect(windows.primaryModifierHeld({ metaKey: false, ctrlKey: true })).toBe(true);
    expect(windows.primaryModifierHeld({ metaKey: true, ctrlKey: false })).toBe(false);
    expect(linux.primaryModifierHeld({ metaKey: true, ctrlKey: false })).toBe(false);
  });

  it("has traffic lights exactly when the title bar is the macOS overlay", () => {
    for (const platform of [mac, windows, linux]) {
      expect(platform.trafficLights !== null).toBe(platform.titleBar === "mac-overlay");
    }
  });

  // 跨语言事实只在 platform-facts.json：TS 直接读它，后端由 apps/backend/tests/test_platform_facts_contract.py 核对。
  it("cross-language facts come from platform-facts.json", () => {
    for (const platform of [mac, windows, linux]) {
      const facts = PLATFORM_FACTS.platforms[platform.id];
      expect({
        executableSuffix: platform.executableSuffix,
        pathCaseSensitive: platform.pathCaseSensitive,
        appBundleDepth: platform.appBundleDepth,
      }).toEqual(facts);
    }
    expect(Object.keys(PLATFORM_FACTS.platforms).sort()).toEqual(["darwin", "linux", "win32"]);
  });
});

describe("playwrightKeys", () => {
  // 潜在缺陷：E2E 手抄按键或用 Playwright 的 ControlOrMeta（按跑测试的机器判断），与应用认定的平台对不上。
  it("resolves mod by the given platform and uses physical key names", () => {
    expect(playwrightKeys("mod+v", mac)).toBe("Meta+KeyV");
    expect(playwrightKeys("mod+v", windows)).toBe("Control+KeyV");
    expect(playwrightKeys("ctrl+shift+v", linux)).toBe("Control+Shift+KeyV");
    expect(playwrightKeys("mod+alt+b", mac)).toBe("Meta+Alt+KeyB");
    expect(playwrightKeys("ctrl+shift+period", windows)).toBe("Control+Shift+Period");
    expect(playwrightKeys("ctrl+backquote", mac)).toBe("Control+Backquote");
    expect(playwrightKeys("mod+shift+7", linux)).toBe("Control+Shift+Digit7");
    expect(playwrightKeys("shift+f3", windows)).toBe("Shift+F3");
    expect(playwrightKeys("mod+enter", mac)).toBe("Meta+Enter");
  });

  // 第三方编辑器的文字编辑键按 navigator 判断 Mod，交给 Playwright 按浏览器所在系统解释。
  it("leaves mod to the browser's system when no platform is given", () => {
    expect(playwrightKeys("mod+shift+z")).toBe("ControlOrMeta+Shift+KeyZ");
  });

  it("rejects parts the vocabulary does not know", () => {
    expect(() => playwrightKeys("mod+nonsense", mac)).toThrow(/未登记的按键部件/);
  });
});
