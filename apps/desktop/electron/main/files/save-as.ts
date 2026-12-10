import fs from "node:fs";
import path from "node:path";
import { app, dialog, type SaveDialogOptions } from "electron";

import type { SaveAsSource } from "../../shared/host-contract";
import { logDesktopEvent } from "../desktop-log";
import { currentPlatform } from "../host-platform";
import { HostUserError } from "../host-user-error";
import { getMainWindow } from "../window";

/**
 * 「另存为」：原生存储为对话框让用户选位置，再把来源复制过去，返回保存到的路径；用户取消为 null。
 *
 * 对话框挂在主窗口上（模态、跟随主窗口所在屏幕），默认位置是系统下载目录加来源文件名。覆盖同名文件由系统对话框
 * 确认（Linux 需显式开 `showOverwriteConfirmation`）；但凡牵涉已存在的文件夹（文件夹覆盖文件、任何东西覆盖文件夹）
 * 一律拒绝而不是删除重建：系统对话框只问「替换」，用户未必意识到会删掉整个文件夹的内容。
 *
 * 来源已由 `ipc.ts` 校验（路径存在、字节有上限、名字是单纯文件名）。
 */
export async function saveAs(source: SaveAsSource): Promise<string | null> {
  const sourcePath = "path" in source ? source.path : null;
  const name = sourcePath === null ? (source as { name: string }).name : path.basename(sourcePath);
  const options: SaveDialogOptions = {
    defaultPath: path.join(app.getPath("downloads"), name),
    properties: ["createDirectory", "showOverwriteConfirmation"],
  };
  const window = getMainWindow();
  const { canceled, filePath } = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
  if (canceled || !filePath) return null;
  if (sourcePath === null) await writeBytes((source as { bytes: Uint8Array }).bytes, filePath);
  else await copyPath(sourcePath, filePath);
  logDesktopEvent("INFO", "file_actions", "file_saved_as", {
    source: sourcePath === null ? "bytes" : "path",
    extension: path.extname(filePath).toLowerCase(),
  });
  return filePath;
}

async function writeBytes(bytes: Uint8Array, target: string): Promise<void> {
  await refuseExistingDirectory(target);
  await fs.promises.writeFile(target, bytes);
}

/**
 * 文件直接复制（目标已存在的文件已由对话框确认覆盖）；目录递归复制到一个尚不存在的位置。目标就是来源本身时什么也不做
 * （复制到自己会先截断再读，文件就空了）；目录复制进自己的子目录会无限递归，`fs.cp` 自己会拒绝，这里换成用户说法。
 */
async function copyPath(source: string, target: string): Promise<void> {
  if (await samePath(source, target)) return;
  const directory = (await fs.promises.stat(source)).isDirectory();
  if (directory && (await exists(target))) throw new HostUserError(`「${path.basename(target)}」已存在，换个名字再保存文件夹`);
  if (!directory) {
    await refuseExistingDirectory(target);
    await fs.promises.copyFile(source, target);
    return;
  }
  const real = await fs.promises.realpath(source);
  if (isInside(path.resolve(target), real) || isInside(path.resolve(target), source)) {
    throw new HostUserError("不能把文件夹保存到它自己里面");
  }
  // 符号链接按链接本身复制（不跟随），与访达、资源管理器复制文件夹一致，也不会因链接成环而无限展开。
  await fs.promises.cp(source, target, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
}

async function refuseExistingDirectory(target: string): Promise<void> {
  const stat = await fs.promises.stat(target).catch(() => null);
  if (stat?.isDirectory()) throw new HostUserError(`「${path.basename(target)}」是已存在的文件夹，换个名字再保存`);
}

async function samePath(source: string, target: string): Promise<boolean> {
  if (!(await exists(target))) return false;
  // realpath 抹平符号链接与 `..` 造成的不同写法。
  const [a, b] = await Promise.all([fs.promises.realpath(source), fs.promises.realpath(target)]);
  return a === b;
}

/**
 * `child` 是否就是 `parent` 或在它里面。大小写不敏感的默认文件系统上（`HostPlatform.pathCaseSensitive`）只差大小写的
 * 两个路径是同一处，先折叠再比；否则认不出「存进自己里面」，只能等 `fs.cp` 抛系统错误，用户看到的是「宿主操作失败」。
 */
function isInside(child: string, parent: string): boolean {
  const fold = (value: string) => (currentPlatform().pathCaseSensitive ? value : value.toLowerCase());
  const relative = path.relative(fold(parent), fold(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function exists(target: string): Promise<boolean> {
  return fs.promises.lstat(target).then(() => true, () => false);
}
