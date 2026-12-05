import fs from "node:fs";
import path from "node:path";
import { expect, test } from "@playwright/test";
import { backendBaseUrl, desktopFetch, launchDesktop, openNewConversation, unstartedSession, waitForAppShell } from "./desktop-app";
import { appKeys } from "../e2e/app-keys";

/**
 * 真实宿主里的终端粘贴：系统剪贴板（Electron `clipboard`）→ xterm → 真实 Worker 与 shell。
 * 入口按应用认定的平台取（`lib/terminal/terminal-keyboard.ts`）：Windows / Linux 两条都走——登记的 `terminalPaste`
 * （Ctrl+Shift+V，视图读剪贴板）与终端语义的 Ctrl+V（Chromium 原生 paste 事件）；macOS 只有一条，登记的 ⌘V 就是
 * 原生 paste 事件。
 * - 停在 shell 提示符时 shell 开着 bracketed paste：多行直接送入、不确认，也不会被当成命令执行。
 * - 前台程序没开 bracketed paste（这里是 `cat`）：多行会被逐行执行，先确认；取消则什么都不送。
 * 只在 POSIX 上跑：Windows 的 shell 与 ConPTY 下的 bracketed paste 另有待办（AGENTS.md「终端交互」）。
 */
test.skip(process.platform === "win32", "Windows 终端粘贴另有待办");

/** 本平台的粘贴入口：键位取自快捷键登记表，不手抄。 */
function pasteEntries(keys: Awaited<ReturnType<typeof appKeys>>): Record<string, string> {
  const registered = keys.shortcut("terminalPaste");
  // macOS 的 ⌘V 不归终端视图读剪贴板，直接放行原生 paste 事件；其他平台的普通 Ctrl+V 是终端语义，不在登记表里。
  return keys.platform.primaryModifier === "meta"
    ? { native: registered }
    : { reading: registered, native: keys.combo("ctrl+v") };
}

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
      const paste = pasteEntries(await appKeys(page));

      const write = (text: string) => app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text);
      const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog")).filter({ hasText: "粘贴并执行？" });
      const marker = (name: string) => path.join(workspacePath, name);

      // 提示符处：shell 开着 bracketed paste 时不确认、不执行，整段停在命令行上。macOS 自带的 bash 3.2 没有它，
      // 提示符处与下面的 cat 一样要确认，这一段不适用；由终端里的 shell 自己报版本（zsh 报 z）。
      await page.keyboard.type('echo "bp-${BASH_VERSINFO[0]:-z}${BASH_VERSINFO[1]:-}"');
      await page.keyboard.press("Enter");
      await expect(screen).toContainText(/bp-(z|\d{2,})/);
      const version = /bp-(z|\d{2,})/.exec(await screen.innerText())![1];
      const promptBracketed = version === "z" || Number(version) >= 51;
      for (const [entry, key] of promptBracketed ? Object.entries(paste) : []) {
        await write(`printf x > ${entry}-1\nprintf x > ${entry}-2\n`);
        await page.keyboard.press(key);
        await expect(screen).toContainText(`printf x > ${entry}-2`);
        await expect(confirm).toHaveCount(0);
        expect(fs.existsSync(marker(`${entry}-1`)), `${entry} paste ran a command`).toBe(false);
        await page.keyboard.press("Control+C");
      }

      // cat 不开 bracketed paste：多行要先确认；取消什么都不送，确认后原样到达。
      // 等命令真的开始执行再粘贴：回车后 shell 关掉 bracketed paste 之前粘贴，会按「不用确认」直接送进去。
      // 就绪标记由命令自己打印（`%s` 拼出来，回显的命令行里没有这串字）。
      await page.keyboard.type("printf 'cat-%s\\n' ready; cat > pasted.txt");
      await page.keyboard.press("Enter");
      await expect(screen).toContainText("cat-ready");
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
        .toBe(Object.keys(paste).map((entry) => `${entry}-a\n${entry}-b\n`).join(""));
    } finally {
      if (terminalUrl) await desktopFetch(terminalUrl, { method: "DELETE" });
      await app.close();
    }
  });
}

