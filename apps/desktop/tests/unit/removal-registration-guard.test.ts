import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * 按会话 / 工作区 id 存放状态的 store 必须在同一文件里登记释放（`sessionRemoval` / `workspaceRemoval.register`）。
 * 删除动作曾手工点名一串 store，漏掉的（提问草稿、提议镜像）从不释放；改成各 store 自己登记后，这里守住
 * 「新加的按 id 存放的 store 也登记了」。只认一类写法：zustand store 或模块级的数字键 Map，里面出现按数字 id
 * 做键的表（`bySession`、`Record<number`、`Map<number`）。
 */
const ROOT = path.resolve(__dirname, "../..");

/** 合理的例外：路径 → 理由。 */
const ALLOWED: Record<string, string> = {
  // 按工作区作用域常驻的测试 / 授权进度；后端删除工作区时已按作用域取消授权，workspace id 不复用，留着的实例不会再被取到。
  "lib/mcp/server-test-controller.ts": "按作用域常驻，见类 docstring",
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

const HOLDS_STATE = /from "zustand"|^(?:export )?const \w+ = new Map<number|static readonly \w+ = new Map<number/m;
const KEYED_BY_ID = /bySession|Record<number|Map<number/;
const REGISTERS = /\b(?:session|workspace)Removal\.register\(/;

describe("按 id 存放的 store 登记删除后的释放", () => {
  it("lib/ 下按会话或工作区 id 做键的 store 都登记了 removal", () => {
    const offenders = files(path.join(ROOT, "lib"))
      .map((file) => ({ file: path.relative(ROOT, file).split(path.sep).join("/"), text: readFileSync(file, "utf8") }))
      .filter(({ file, text }) => HOLDS_STATE.test(text) && KEYED_BY_ID.test(text) && !REGISTERS.test(text) && !(file in ALLOWED))
      .map(({ file }) => file);
    expect(offenders).toEqual([]);
  });

  it("白名单里的文件仍存在（删掉或改名后同步移出）", () => {
    for (const file of Object.keys(ALLOWED)) expect(statSync(path.join(ROOT, file)).isFile()).toBe(true);
  });
});
