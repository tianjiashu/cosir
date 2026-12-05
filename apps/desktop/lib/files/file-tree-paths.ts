/**
 * 文件浏览器里的路径关系。路径一律是来源自己的写法（工作区为相对工作区根的路径，根是 `""`；本机为绝对路径的唯一写法，
 * 根是某个绝对目录，见 `LocalPath.text`），分隔符恒为 `/`，所以两种来源共用这几条按段拼接的规则。
 * 「两个本机路径是不是同一个位置、谁包含谁」不在这里：大小写与根的写法按平台定，归 `LocalPath`。
 */

/**
 * 根下一个路径的祖先目录，从根开始、不含路径本身；根本身的祖先只有根。目录树判断哪些目录可见、展开到某处，
 * 都按这个顺序。调用方保证 `path` 在 `root` 之下且前缀写法一致（树里的路径都由根拼出）。
 */
export function ancestorsWithin(root: string, path: string): string[] {
  const parts = relativeParts(root, path);
  return [root, ...parts.slice(1).map((_, index) => joinUnder(root, parts.slice(0, index + 1)))];
}

/** 相对路径的上一级（根是 `""`）；只用于工作区路径与文档目录这类相对写法。 */
export function parentPath(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
}

function relativeParts(root: string, path: string): string[] {
  const rest = root === "" ? path : path.slice(root.length);
  return rest.split("/").filter(Boolean);
}

/** 根下按段拼出的路径。 */
export function joinUnder(root: string, parts: readonly string[]): string {
  if (!parts.length) return root;
  return root === "" ? parts.join("/") : `${root.replace(/\/$/, "")}/${parts.join("/")}`;
}

