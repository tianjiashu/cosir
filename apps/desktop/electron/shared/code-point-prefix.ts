/**
 * 按长度上限截文本前缀，只在完整字符（码点）边界处断开。
 *
 * 上限仍按 JS 的 `length`（UTF-16 码元）计，各处上限本来就这样量；但 `slice(0, max)` 会把 emoji 等补充平面字符的
 * 代理对切成两半，落单的代理项无法编码成 UTF-8：送到后端成为写库即报错的 `str`，界面上显示成乱码方块。截断用户、
 * 网页或模型文字的地方一律经这里，不直接 `slice`。宿主与渲染进程都用，所以放在两边共用的 `shared/`。
 */
export function codePointPrefix(text: string, max: number): string {
  if (text.length <= max) return text;
  const end = Math.max(0, max);
  // 断点正好落在代理对中间（前一个是高位代理）时退一位，整个字符留给被截掉的那部分。
  const splitsPair = end > 0 && isHighSurrogate(text.charCodeAt(end - 1));
  return text.slice(0, splitsPair ? end - 1 : end);
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
