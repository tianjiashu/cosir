import { frontendLog } from "@/lib/logging/frontend-log";
import { notify } from "@/lib/notify";

/**
 * 一次写入剪贴板的内容：纯文本恒有；带 `html` 时同时写富文本，贴进飞书、文档保留排版，贴进纯文本编辑器
 * 仍得到干净的文字。
 */
export type ClipboardContent = { text: string; html?: string };

type CopyTextOptions = {
  /** 成功提示的标题，如「已复制内容」。 */
  success: string;
  description?: string;
  /** 失败提示的标题，缺省「复制失败」。 */
  failure?: string;
  /** 失败日志的稳定事件名与业务字段；剪贴板失败多因 WebView 权限或焦点，需要能排查。 */
  logEvent: string;
  logData?: Record<string, unknown>;
};

/**
 * 写剪贴板的唯一出口：纯文本走 `writeText`，带 HTML 时用 `ClipboardItem` 同时写两种格式。不给反馈，
 * 反馈由调用方按界面决定（`copyText` 弹提示，`CopyIconButton` 就地变对勾）。
 *
 * 经 Promise 链调用：环境缺少 clipboard API 时的同步 TypeError 也落到调用方的失败分支。
 */
export function writeClipboard(content: string | ClipboardContent): Promise<void> {
  const { text, html } = typeof content === "string" ? { text: content, html: undefined } : content;
  return Promise.resolve().then(() => html === undefined
    ? navigator.clipboard.writeText(text)
    : navigator.clipboard.write([new ClipboardItem({
      "text/plain": new Blob([text], { type: "text/plain" }),
      "text/html": new Blob([html], { type: "text/html" }),
    })]));
}

/**
 * 把一张图写进剪贴板：剪贴板只稳定支持 PNG，其他格式（JPEG、WebP、SVG）先画到画布上转成 PNG。地址是应用自己的
 * 资源地址（附件、工作区文件），同源可读。
 */
async function writeClipboardImage(src: string): Promise<void> {
  const response = await fetch(src);
  if (!response.ok) throw new Error(`读取图片失败：HTTP ${response.status}`);
  const blob = await response.blob();
  const png = blob.type === "image/png" ? blob : await pngOf(blob);
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

async function pngOf(blob: Blob): Promise<Blob> {
  const url = URL.createObjectURL(blob);
  try {
    // Chromium 的 createImageBitmap 不接受 SVG；Image 与界面显示使用同一条解码路径。
    const image = new Image();
    image.src = url;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    canvas.getContext("2d")!.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("图片转换失败"))), "image/png"));
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * 写入剪贴板并给出全应用一致的反馈：成功提示、失败提示并记 WARNING 日志。内容是文字（可带富文本）或一张图
 * （`{ image: 地址 }`）。终端等自带状态条的组件不走这里，它们在自己的界面里给反馈。
 */
export async function copyText(content: string | ClipboardContent | { image: string }, options: CopyTextOptions): Promise<boolean> {
  try {
    await (typeof content === "object" && "image" in content ? writeClipboardImage(content.image) : writeClipboard(content));
  } catch (error) {
    notify.error(options.failure ?? "复制失败", { error, fallback: "无法写入剪贴板" });
    void frontendLog("WARNING", options.logEvent, "写入剪贴板失败", { data: options.logData, error });
    return false;
  }
  notify.success(options.success, { description: options.description });
  return true;
}
