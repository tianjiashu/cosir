/**
 * 桌面 E2E 的隐藏窗口钩子：经 Electron `-r` 在宿主入口之前加载（Playwright 会删掉 NODE_OPTIONS，只能走命令行）。
 * 跑用例时不打扰正在用电脑的人：窗口一律不显示、不抢焦点、不在 Dock 里出现；渲染不因窗口隐藏而节流。
 * 用构造代理而不是子类替换 BrowserWindow：子类实例 `BrowserWindow.getAllWindows()` 认不出来。
 * 生产代码不含此钩子；要看真实窗口的用例（`window-frame.spec.ts`）启动时不加载它。
 */
const Module = require("node:module");

const originalLoad = Module._load;
let hiddenElectron = null;

Module._load = function load(request, ...rest) {
  const electron = originalLoad.call(this, request, ...rest);
  if (request !== "electron" || !electron?.BrowserWindow) return electron;
  if (hiddenElectron) return hiddenElectron;
  const HiddenBrowserWindow = new Proxy(electron.BrowserWindow, {
    construct(target, [options = {}]) {
      const window = Reflect.construct(target, [{
        ...options,
        show: false,
        webPreferences: { ...options.webPreferences, backgroundThrottling: false },
      }], target);
      window.show = () => undefined;
      window.showInactive = () => undefined;
      window.focus = () => undefined;
      return window;
    },
  });
  void electron.app.whenReady().then(() => electron.app.dock?.hide());
  hiddenElectron = new Proxy(electron, {
    get: (target, key) => (key === "BrowserWindow" ? HiddenBrowserWindow : Reflect.get(target, key)),
  });
  return hiddenElectron;
};
