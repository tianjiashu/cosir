import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";

import { desktopFetch, backendBaseUrl, launchDesktop, openNewConversation, unstartedSession, waitForAppShell } from "./desktop-app";

/**
 * 原生网页画面不受 CSS 隐藏控制（停靠区内容只是 `hidden`）：真实宿主与后端里守住「只有激活且可见的网页挂在主窗口上、
 * 摆在它的槽位里」。切到别的标签、收起停靠区、弹出「+」菜单时摘下；切回来挂回同一个 webContents（网页没有重建）。
 */
test("停靠区只摆放激活且可见的网页：切走、收起、弹出菜单都摘下，切回同一个页面", async () => {
  const server = http.createServer((request, response) => {
    const name = request.url === "/b" ? "乙页面" : "甲页面";
    response.end(`<title>${name}</title><h1>${name}</h1>`);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const { app, page, home } = await launchDesktop();
    try {
      await waitForAppShell(page);
      const base = await backendBaseUrl(page);
      const root = path.join(home, "workspace");
      fs.mkdirSync(root);
      const response = await desktopFetch(`${base}/workspaces`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "摆放验收", root_path: root }),
      });
      expect(response.status).toBe(200);
      const workspace = await response.json() as { workspace_id: number };
      const session = await unstartedSession(base, workspace.workspace_id);
      await page.reload();
      await openNewConversation(page, "摆放验收", session);

      const panel = page.locator("aside[data-dock]");
      const tabs = panel.getByRole("tablist", { name: "右侧面板标签" });
      // 认这个页面所在的主窗口，不按窗口顺序：宿主另有不显示的停靠窗口（`TabParkingWindow`）。
      const mainWindow = await app.browserWindow(page);
      const nativeViews = () => app.evaluate(({ WebContentsView }, window: Electron.BrowserWindow) => {
        return window.contentView.children.flatMap(view => view instanceof WebContentsView && view.webContents !== window.webContents
          ? [{ id: view.webContents.id, url: view.webContents.getURL(), bounds: view.getBounds() }] : []);
      }, mainWindow);
      /** 主窗口上恰好挂着 `url` 这一个网页、bounds 等于槽位；返回它的 webContents id。 */
      const expectPlaced = async (url: string) => {
        await page.mouse.move(0, 0);
        const slotBox = (await page.locator("[data-browser-slot]").boundingBox())!;
        const zoom = await mainWindow.evaluate((window) => window.webContents.getZoomFactor());
        const bounds = Object.fromEntries(Object.entries(slotBox).map(([key, value]) => [key, Math.round(value * zoom)]));
        await expect.poll(async () => (await nativeViews()).map(view => ({ url: view.url, bounds: view.bounds }))).toEqual([{ url, bounds }]);
        return (await nativeViews())[0].id;
      };
      const open = async (url: string, title: string, via: (page: Page) => Promise<void>) => {
        await via(page);
        await expect(panel.getByLabel("网址")).toBeFocused();
        await panel.getByLabel("网址").fill(url);
        await panel.getByLabel("网址").press("Enter");
        await expect(tabs.getByRole("tab", { name: title })).toHaveAttribute("aria-selected", "true");
      };
      const addFromMenu = (item: string) => async (current: Page) => {
        await panel.getByRole("button", { name: "添加内容" }).click();
        await current.getByRole("menuitem", { name: item }).click();
      };

      await open(`${origin}/a`, "甲页面", async (current) => {
        await current.getByRole("button", { name: "打开右侧面板" }).click();
        await panel.getByRole("button", { name: "浏览器", exact: true }).click();
      });
      const first = await expectPlaced(`${origin}/a`);
      await open(`${origin}/b`, "乙页面", addFromMenu("浏览器"));
      const second = await expectPlaced(`${origin}/b`);
      expect(second).not.toBe(first);

      // 切到另一个网页：只换挂上的那一个。
      await tabs.getByRole("tab", { name: "甲页面" }).click();
      expect(await expectPlaced(`${origin}/a`)).toBe(first);

      // 切到非网页标签：网页全部摘下；切回来挂回同一个页面。
      await addFromMenu("文件")(page);
      await expect(tabs.getByRole("tab", { name: "文件" })).toHaveAttribute("aria-selected", "true");
      await expect.poll(nativeViews).toEqual([]);
      await tabs.getByRole("tab", { name: "甲页面" }).click();
      expect(await expectPlaced(`${origin}/a`)).toBe(first);

      // 收起停靠区：内容仍挂着，但原生画面必须摘下。
      await panel.getByRole("button", { name: "收起右侧面板" }).click();
      await expect.poll(nativeViews).toEqual([]);
      await page.getByRole("button", { name: "打开右侧面板" }).click();
      expect(await expectPlaced(`${origin}/a`)).toBe(first);

      // 「+」菜单盖到网页上：先放冻结帧再摘下，菜单关掉后挂回。
      await panel.getByRole("button", { name: "添加内容" }).click();
      await expect(page.getByRole("menuitem", { name: "浏览器" })).toBeVisible();
      await expect.poll(nativeViews).toEqual([]);
      await page.keyboard.press("Escape");
      expect(await expectPlaced(`${origin}/a`)).toBe(first);
    } finally {
      await app.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});
