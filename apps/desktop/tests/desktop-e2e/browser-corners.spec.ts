import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";

import { desktopFetch, backendBaseUrl, launchDesktop, openNewConversation, unstartedSession, waitForAppShell } from "./desktop-app";
import { appKeys } from "../e2e/app-keys";

/** 真实宿主与后端：DOM 裁切无法约束 WebContentsView，守住矩形槽贴边、原生 bounds 与冻结恢复。 */
test("浏览器原生画面贴着停靠区边缘，铺满还原与冻结帧保持同一槽位", async () => {
  const testInfo = test.info();
  const server = http.createServer((_request, response) => {
    response.end('<title>贴边本机页面</title><body style="margin:0;background:#bfdbfe;box-shadow:inset 0 -8px #2563eb;min-height:100vh"><h1 style="margin:0">原生网页</h1><p>底部蓝线应贴着窗口底边完整可见</p></body>');
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  try {
    const { app, page, home } = await launchDesktop();
    try {
      await waitForAppShell(page);
      const base = await backendBaseUrl(page);
      const root = path.join(home, "workspace");
      fs.mkdirSync(root);
      const response = await desktopFetch(`${base}/workspaces`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "贴边验收", root_path: root }),
      });
      expect(response.status).toBe(200);
      const workspace = await response.json() as { workspace_id: number };
      const session = await unstartedSession(base, workspace.workspace_id);
      await page.reload();
      await openNewConversation(page, "贴边验收", session);
      // 会话还没有网页：打开面板，从内容选择新开空白页并激活它，焦点在地址栏。
      await page.getByRole("button", { name: "打开右侧面板" }).click();
      const panel = page.locator("aside[data-dock]");
      await panel.getByRole("button", { name: "浏览器", exact: true }).click();
      await expect(panel.getByLabel("网址")).toBeFocused();
      await panel.getByLabel("网址").fill(url);
      await panel.getByLabel("网址").press("Enter");
      await expect(panel.getByRole("tab", { name: "贴边本机页面" })).toBeVisible();
      // 模态弹层会把背后的面板标记为 aria-hidden，槽位仍在 DOM 中承担冻结画面。
      const slot = page.locator("[data-browser-slot]");
      // 认这个页面所在的主窗口，不按窗口顺序：宿主另有不显示的停靠窗口（`TabParkingWindow`）。
      const mainWindow = await app.browserWindow(page);
      const nativeViews = () => app.evaluate(({ WebContentsView }, window: Electron.BrowserWindow) => {
        return window.contentView.children.flatMap(view => view instanceof WebContentsView && view.webContents !== window.webContents
          ? [{ id: view.webContents.id, url: view.webContents.getURL(), bounds: view.getBounds() }] : []);
      }, mainWindow);
      const checkPlacement = async () => {
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toBeHidden();
        // 停靠区贴边、没有圆角：槽位一直铺到面板的右边与底边，不再为圆角留白。
        const panelBox = (await panel.boundingBox())!;
        const slotBox = (await slot.boundingBox())!;
        expect(panelBox.y + panelBox.height - slotBox.y - slotBox.height).toBeCloseTo(0, 1);
        expect(panelBox.x + panelBox.width - slotBox.x - slotBox.width).toBeCloseTo(0, 1);
        const zoom = await mainWindow.evaluate((window) => window.webContents.getZoomFactor());
        const bounds = Object.fromEntries(Object.entries(slotBox).map(([key, value]) => [key, Math.round(value * zoom)]));
        await expect.poll(async () => (await nativeViews()).map(view => ({ url: view.url, bounds: view.bounds }))).toEqual([{ url, bounds }]);
        return panelBox.width;
      };
      const width = await checkPlacement();
      const id = (await nativeViews())[0].id;
      await page.screenshot({ path: testInfo.outputPath("browser-dom-normal.png") });
      await panel.getByRole("button", { name: "铺满右侧面板" }).click();
      expect(await checkPlacement()).toBeGreaterThan(width);

      await panel.getByLabel("网址").click();
      await page.keyboard.press((await appKeys(page)).shortcut("commandPalette"));
      const frozen = slot.locator("img");
      await expect(frozen).toBeVisible();
      await expect.poll(() => frozen.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0)).toBe(true);
      await expect.poll(nativeViews).toEqual([]);
      expect(await frozen.boundingBox()).toEqual(await slot.boundingBox());
      await page.screenshot({ path: testInfo.outputPath("browser-dom-frozen.png") });
      await page.keyboard.press("Escape");
      await expect(frozen).toHaveCount(0);
      await checkPlacement();
      expect((await nativeViews())[0].id).toBe(id);

      await panel.getByRole("button", { name: "显示会话" }).click();
      expect(await checkPlacement()).toBeCloseTo(width, 1);
      await testInfo.attach("native-view-restored", { body: JSON.stringify(await nativeViews()), contentType: "application/json" });
    } finally {
      await app.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
