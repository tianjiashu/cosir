import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { backendBaseUrl, desktopFetch, launchDesktop, openNewConversation, unstartedSession, waitForAppShell } from "./desktop-app";

/**
 * 真实宿主里的终端粘贴：系统剪贴板（Electron `clipboard`）→ xterm → 真实 Worker 与 shell。
 * 两条入口都走：Ctrl+Shift+V（视图读剪贴板）与 Ctrl+V（Chromium 原生 paste 事件）。
 * - 停在 shell 提示符时 shell 开着 bracketed paste：多行直接送入、不确认，也不会被当成命令执行。
 * - 前台程序没开 bracketed paste（这里是 `cat`）：多行会被逐行执行，先确认；取消则什么都不送。
 * 只在 POSIX 上跑：Windows 的 shell 与 ConPTY 下的 bracketed paste 另有待办（AGENTS.md「终端交互」）。
 */
test.skip(process.platform === "win32", "Windows 终端粘贴另有待办");

const paste = { reading: "Control+Shift+V", native: "Control+V" } as const;

for (const shell of ["bash", "zsh"] as const) {
  test(`pastes multi-line text into ${shell} safely`, async () => {
    const { app, page, home } = await launchDesktop();
    let terminalUrl: string | null = null;
    try {
      await waitForAppShell(page);
      const backend = await backendBaseUrl(page);
      const workspacePath = path.join(home, "workspace");
      fs.mkdirSync(workspacePath);
      const workspace = await (await desktopFetch(`${backend}/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "粘贴验收", root_path: workspacePath }),
      })).json();
      const session = await unstartedSession(backend, workspace.workspace_id);
      const created = await desktopFetch(`${backend}/sessions/${session}/terminal/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shell }),
      });
      expect(created.status, await created.clone().text()).toBe(200);
      const terminal = (await created.json()).terminalSessionId as string;
      terminalUrl = `${backend}/sessions/${session}/terminal/sessions/${terminal}`;

      await openNewConversation(page, "粘贴验收", session);
      await page.getByRole("button", { name: /^终端，/ }).click();
      const screen = page.locator(`[data-terminal-session="${terminal}"] .xterm-rows`);
      const surface = page.locator(`[data-terminal-session="${terminal}"] .xterm-screen`);
      await expect(screen).not.toHaveText(/^\s*$/, { timeout: 30_000 });
      await surface.click();

      const write = (text: string) => app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
      const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog")).filter({ hasText: "粘贴并执行？" });
      const marker = (name: string) => path.join(workspacePath, name);

      // 提示符处：bracketed paste 开着，不确认、不执行，整段停在命令行上。
      for (const [entry, key] of Object.entries(paste)) {
        await write(`printf x > ${entry}-1\nprintf x > ${entry}-2\n`);
        await page.keyboard.press(key);
        await expect(screen).toContainText(`printf x > ${entry}-2`);
        await expect(confirm).toHaveCount(0);
        expect(fs.existsSync(marker(`${entry}-1`)), `${entry} paste ran a command`).toBe(false);
        await page.keyboard.press("Control+C");
      }

      // cat 不开 bracketed paste：多行要先确认；取消什么都不送，确认后原样到达。
      await page.keyboard.type("cat > pasted.txt");
      await page.keyboard.press("Enter");
      for (const [entry, key] of Object.entries(paste)) {
        await write(`${entry}-cancelled\n`);
        await page.keyboard.press(key);
        await expect(confirm).toBeVisible();
        await confirm.getByRole("button", { name: "取消" }).click();
        await expect(confirm).toHaveCount(0);

        await write(`${entry}-a\n${entry}-b\n`);
        await page.keyboard.press(key);
        await expect(confirm).toContainText("共 2 行");
        await confirm.getByRole("button", { name: "粘贴" }).click();
        await expect(screen).toContainText(`${entry}-b`);
      }
      await surface.click();
      await page.keyboard.press("Control+D");
      await expect.poll(() => fs.existsSync(marker("pasted.txt")) && fs.readFileSync(marker("pasted.txt"), "utf8"))
        .toBe("reading-a\nreading-b\nnative-a\nnative-b\n");
    } finally {
      if (terminalUrl) await desktopFetch(terminalUrl, { method: "DELETE" });
      await app.close();
    }
  });
}

