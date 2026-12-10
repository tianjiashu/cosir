/**
 * 文件名的扩展名（不含点，保留原大小写）；没有时为 null。全仓「什么算扩展名」只在这里：点不在开头（`.env` 不算），
 * 其后 1–10 位字母数字。长度上限让「最后一个点之后的任意内容」（`报告.final draft for review`）不被当成扩展名——
 * 中间截断的尾段、空态的类型文案与胶囊角标都依赖它有上限。
 */
/** 路径的最后一段：`/` 与 `\\` 都算分隔符，目录的尾分隔符不计；全是分隔符时原样返回。 */
export function baseName(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).at(-1) || trimmed || path;
}

export function fileExtension(name: string): string | null {
  return /^[^.][\s\S]*\.([A-Za-z0-9]{1,10})$/.exec(name)?.[1] ?? null;
}

/** 一种图片类型的扩展名不止一个或与 MIME 子类型不同的；其余类型的扩展名就是子类型。第一个是补上时用的。 */
const IMAGE_EXTENSIONS: Record<string, readonly string[]> = { jpeg: ["jpg", "jpeg"], "svg+xml": ["svg"] };
/** 名字主体的长度：各系统单个文件名的上限约 255 字节，中文一字三字节，留出扩展名。 */
const MAX_IMAGE_STEM = 80;

/**
 * 没有对应文件的图片（附件、截图、MCP 结果、本机网页图片）存成文件时的名字：名字可能带着外部文字（MCP 工具名、网页地址），
 * 路径分隔符、Windows 不许的字符与控制字符换成 `-`，去掉首尾的点与空白，限长；扩展名以图片的实际类型为准——名字里
 * 的「扩展名」不是这种类型的（工具名 `draw.io`、读进来已转成 PNG 的 `a.bmp`）不算数，照样补上真的。类型认不出时不补。
 */
export function imageFileName(name: string, contentType: string | null): string {
  const subtype = /^image\/([a-z0-9.+-]+)/i.exec(contentType ?? "")?.[1]?.toLowerCase() ?? "";
  const extensions = IMAGE_EXTENSIONS[subtype] ?? (/^[a-z0-9]+$/.test(subtype) ? [subtype] : []);
  // eslint-disable-next-line no-control-regex
  const clean = name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "-").replace(/^[-.\s]+|[-.\s]+$/g, "");
  const own = fileExtension(clean);
  const keep = own !== null && (extensions.length === 0 || extensions.includes(own.toLowerCase()));
  const stem = keep ? clean.slice(0, -own.length - 1) : clean;
  const extension = keep ? own : extensions[0];
  const base = Array.from(stem).slice(0, MAX_IMAGE_STEM).join("").trimEnd() || "图片";
  return extension ? `${base}.${extension}` : base;
}
