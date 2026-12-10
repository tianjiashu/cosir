import { contextBridge, ipcRenderer, webUtils } from "electron";

import {
  HOST_CHANNEL,
  type BackendSnapshot,
  type BrowserPageAction,
  type BrowserState,
  type CosirHost,
  type HostReply,
  HOME_DIR_ARGUMENT,
} from "../shared/host-contract";
import { HostPlatform } from "../shared/host-platform";

/**
 * 把宿主控制面以 `window.cosirHost` 暴露给页面；只暴露契约里的方法，`ipcRenderer` 本身不出 preload。
 *
 * 运行在沙箱 preload 中，只能用 Electron 允许的少数模块；这里不做业务校验，入参校验在 main 的 `ipc.ts`。
 */
async function call<T>(channel: string, ...args: unknown[]): Promise<T> {
  const reply = (await ipcRenderer.invoke(channel, ...args)) as HostReply<T>;
  if (!reply.ok) throw new Error(reply.message);
  return reply.value;
}

const host: CosirHost = {
  // 只交 id：未知平台在这里归一成 linux，页面拿到的永远是契约里的三种之一。
  platform: HostPlatform.of(process.platform).id,
  homeDir: process.argv.find((arg) => arg.startsWith(HOME_DIR_ARGUMENT))!.slice(HOME_DIR_ARGUMENT.length),
  backend: {
    snapshot: () => call(HOST_CHANNEL.backendSnapshot),
    restart: () => call(HOST_CHANNEL.backendRestart),
    onChange: (listener) => {
      const forward = (_event: Electron.IpcRendererEvent, snapshot: BackendSnapshot) => listener(snapshot);
      ipcRenderer.on(HOST_CHANNEL.backendChanged, forward);
      return () => ipcRenderer.removeListener(HOST_CHANNEL.backendChanged, forward);
    },
  },
  log: {
    write: (entry) => call(HOST_CHANNEL.logWrite, entry),
  },
  dialog: {
    openDirectory: (options) => call(HOST_CHANNEL.dialogOpenDirectory, options),
  },
  window: {
    setThemeSource: (source) => call(HOST_CHANNEL.windowThemeSource, source),
  },
  browser: {
    state: () => call(HOST_CHANNEL.browserState),
    open: (sessionId, context) => call(HOST_CHANNEL.browserOpen, sessionId, context),
    onStateChanged: (listener) => {
      const forward = (_event: Electron.IpcRendererEvent, state: BrowserState) => listener(state);
      ipcRenderer.on(HOST_CHANNEL.browserStateChanged, forward);
      return () => ipcRenderer.removeListener(HOST_CHANNEL.browserStateChanged, forward);
    },
    place: (tabId, placement) => call(HOST_CHANNEL.browserPlace, tabId, placement),
    freeze: (tabId) => call(HOST_CHANNEL.browserFreeze, tabId),
    navigate: (tabId, navigation) => call(HOST_CHANNEL.browserNavigate, tabId, navigation),
    close: (tabId) => call(HOST_CHANNEL.browserClose, tabId),
    answerDialog: (tabId, dialogId, answer) => call(HOST_CHANNEL.browserAnswerDialog, tabId, dialogId, answer),
    onPageAction: (listener) => {
      const forward = (_event: Electron.IpcRendererEvent, action: BrowserPageAction) => listener(action);
      ipcRenderer.on(HOST_CHANNEL.browserPageAction, forward);
      return () => ipcRenderer.removeListener(HOST_CHANNEL.browserPageAction, forward);
    },
  },
  files: {
    pathOf: (file) => webUtils.getPathForFile(file),
    reveal: (absolutePath) => call(HOST_CHANNEL.filesReveal, absolutePath),
    openExternally: (absolutePath) => call(HOST_CHANNEL.filesOpenExternally, absolutePath),
    quickLook: (absolutePath) => call(HOST_CHANNEL.filesQuickLook, absolutePath),
    thumbnail: (absolutePath, edge) => call(HOST_CHANNEL.filesThumbnail, absolutePath, edge),
    copy: (absolutePaths) => call(HOST_CHANNEL.filesCopy, absolutePaths),
    saveAs: (source) => call(HOST_CHANNEL.filesSaveAs, source),
    startDrag: (absolutePaths) => ipcRenderer.send(HOST_CHANNEL.filesStartDrag, absolutePaths),
  },
};

contextBridge.exposeInMainWorld("cosirHost", host);
