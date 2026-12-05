import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * 「现在是哪个平台、这个平台有什么」只有一处事实：`electron/shared/host-platform/` 的 `HostPlatform`，每进程一个当前平台入口。
 * 这里按语法树扫源码，禁止在别处直接判平台：各处手写的判断曾经口径不一（未知平台在一处归 Linux、另一处原样放行；标题栏
 * 宿主一份规则、页面另推断一份；macOS 上把 Ctrl+点击（系统的右键）也当成「切换选中」），改一处漏一处。业务需要按平台不同时，
 * 问 `HostPlatform` 的事实（如 `primaryModifierHeld`）或用 `pick` 取列。
 *
 * 用语法树而不是按行正则：注释、类型里的平台名（`HostPlatformId` 的字面量）不算；比较、`switch` 分支与调用才算，
 * 写法换行、加括号也绕不过。规则见 `platformDetections`，每条规则下面都有一个绕过写法的反例。
 *
 * 不扫 `scripts/`：构建脚本按跑的机器选写法是正当的（共用事实在 `platform-facts.json`）。测试另有一条规则：
 * E2E 按键只经 `tests/e2e/app-keys.ts` 按应用认定的平台取。
 */
const ROOT = path.resolve(__dirname, "../..");
const SOURCE_DIRS = ["lib", "components", "hooks", "src", "electron/main", "electron/preload", "electron/shared"];
const E2E_DIRS = ["tests/e2e", "tests/desktop-e2e"];

/** 平台事实本身与各进程的当前平台入口。 */
const PLATFORM_SOURCES = [
  "electron/shared/host-platform/",
  "electron/main/host-platform.ts",
  // preload 只取 `HostPlatform.of(process.platform).id` 交给页面。
  "electron/preload/index.ts",
  // 渲染进程的当前平台：宿主报告的为准，没有宿主才按 navigator 推断。
  "lib/host-platform/current-platform.ts",
];

/** 其余例外：`文件 规则` → 理由。例外用不上时测试失败，白名单不会只增不减。 */
const EXCEPTIONS = new Map<string, string>();

/** E2E 里的例外：同上。 */
const E2E_EXCEPTIONS = new Map<string, string>([
  [
    "tests/desktop-e2e/browser-engine.spec.ts ControlOrMeta",
    "这是 `browser_act` 工具自己的参数词汇（Agent 在网页里按键），由宿主 `browser/input/modifiers.ts` 按平台事实解析，不是测试在按应用的键",
  ],
]);

const PLATFORM_IDS = new Set(["darwin", "win32", "linux", "mac", "windows"]);
const EQUALITY = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
]);
const NAVIGATOR_PLATFORM = new Set(["platform", "userAgent", "userAgentData"]);
/** 取值恰好与平台名同形的 `HostPlatform` 事实：比较它们是在问事实（`pathSyntax === "windows"` 是路径语法），不是判平台。 */
const FACTS_WITH_PLATFORM_LIKE_VALUES = new Set(["pathSyntax"]);
const OS_MODULES = new Set(["os", "node:os"]);
const OS_PLATFORM_FUNCTIONS = new Set(["platform", "type"]);

type Finding = { line: number; rule: string };

/** 属性访问的属性名与对象末段（`window.navigator.platform` → `navigator`、`platform`），点号与方括号写法同样看待。 */
function access(node: ts.Node): { object: string | null; name: string } | null {
  if (ts.isPropertyAccessExpression(node)) return { object: tail(node.expression), name: node.name.text };
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) {
    return { object: tail(node.expression), name: node.argumentExpression.text };
  }
  return null;
}

function tail(node: ts.Expression): string | null {
  const inner = unwrap(node);
  if (ts.isIdentifier(inner)) return inner.text;
  return access(inner)?.name ?? null;
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
  return current;
}

function platformIdLiteral(node: ts.Expression): boolean {
  const inner = unwrap(node);
  return ts.isStringLiteralLike(inner) && PLATFORM_IDS.has(inner.text);
}

/** `a || b || c` 拍平成操作数；只在链的最外层调用。 */
function orOperands(node: ts.Expression): ts.Expression[] {
  const inner = unwrap(node);
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
    return [...orOperands(inner.left), ...orOperands(inner.right)];
  }
  return [inner];
}

/** `require("os")` / `import ... from "node:os"` 绑定到的本地名字。 */
function osBindings(source: ts.SourceFile): { namespaces: Set<string>; findings: Finding[] } {
  const namespaces = new Set<string>();
  const findings: Finding[] = [];
  const line = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && OS_MODULES.has(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (clause?.name) namespaces.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const element of bindings.elements) {
          const imported = (element.propertyName ?? element.name).text;
          if (OS_PLATFORM_FUNCTIONS.has(imported)) findings.push({ line: line(element), rule: `os.${imported}()` });
        }
      }
    }
    if (
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && ts.isCallExpression(node.initializer) && ts.isIdentifier(node.initializer.expression)
      && node.initializer.expression.text === "require" && node.initializer.arguments.length === 1
      && ts.isStringLiteralLike(node.initializer.arguments[0]) && OS_MODULES.has(node.initializer.arguments[0].text)
    ) {
      namespaces.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { namespaces, findings };
}

/** 一段源码里直接判平台的写法：`(行号, 规则)`。规则名也是例外表的键的后半段。 */
function platformDetections(text: string, fileName = "source.ts"): Finding[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const { namespaces: osNames, findings } = osBindings(source);
  const add = (node: ts.Node, rule: string) => findings.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule });

  const visit = (node: ts.Node) => {
    const accessed = access(node);
    if (accessed?.object === "process" && accessed.name === "platform") add(node, "process.platform");
    if (accessed?.object === "navigator" && NAVIGATOR_PLATFORM.has(accessed.name)) add(node, `navigator.${accessed.name}`);

    if (ts.isCallExpression(node)) {
      const callee = access(unwrap(node.expression));
      if (callee && callee.object !== null && osNames.has(callee.object) && OS_PLATFORM_FUNCTIONS.has(callee.name)) {
        add(node, `os.${callee.name}()`);
      }
      // 平台由调用方写死：问的仍是某个具体平台，而不是当前平台的事实。
      if (callee?.object === "HostPlatform" && callee.name === "of" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
        add(node, "HostPlatform.of(literal)");
      }
    }

    if (
      ts.isBinaryExpression(node) && EQUALITY.has(node.operatorToken.kind)
      && (platformIdLiteral(node.left) || platformIdLiteral(node.right))
      && ![node.left, node.right].some((side) => FACTS_WITH_PLATFORM_LIKE_VALUES.has(access(unwrap(side))?.name ?? ""))
    ) {
      add(node, "platform-id-comparison");
    }
    if (ts.isCaseClause(node) && platformIdLiteral(node.expression)) add(node, "platform-id-case");

    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
      const parent = unwrapParent(node);
      const outermost = !(ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.BarBarToken);
      if (outermost) {
        const names = orOperands(node).map((operand) => access(operand)?.name ?? null);
        if (names.length === 2 && names.includes("metaKey") && names.includes("ctrlKey")) add(node, "metaKey||ctrlKey");
      }
    }

    if (ts.isIdentifier(node) && (node.text === "isMac" || node.text === "isWindows")) add(node, node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings.sort((a, b) => a.line - b.line);
}

function unwrapParent(node: ts.Node): ts.Node {
  let parent = node.parent;
  while (ts.isParenthesizedExpression(parent)) parent = parent.parent;
  return parent;
}

/**
 * E2E 里自己选按键的写法：Playwright 的 `ControlOrMeta`（按跑测试的机器判断）、手写的 `Meta` 组合与带修饰键的点击、
 * 读 `navigator.platform` / `process.platform` 决定按什么键。按键一律经 `tests/e2e/app-keys.ts`。
 */
function e2eKeyChoices(text: string, fileName = "spec.ts"): Finding[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const findings: Finding[] = [];
  const add = (node: ts.Node, rule: string) => findings.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, rule });
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node)) {
      if (/\bControlOrMeta\b/.test(node.text)) add(node, "ControlOrMeta");
      else if (/^Meta(\+|$)/.test(node.text)) add(node, "Meta");
    }
    const accessed = access(node);
    if (accessed?.object === "navigator" && NAVIGATOR_PLATFORM.has(accessed.name)) add(node, `navigator.${accessed.name}`);
    // 按机器选键：`process.platform === ... ? "Meta+..." : "Control+..."`。按机器选可执行文件路径、跳过用例是正当的，不算。
    if (ts.isConditionalExpression(node) && [node.whenTrue, node.whenFalse].some((branch) => ts.isStringLiteralLike(branch) && /^(Control|Meta|Alt|Shift)(\+|$)/.test(branch.text))) {
      add(node, "platform-chosen-key");
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.tsx?$/.test(name) ? [full] : [];
  });
}

const read = (dirs: string[]) => dirs.flatMap((dir) => files(path.join(ROOT, dir))).map((file) => ({
  file: path.relative(ROOT, file).split(path.sep).join("/"),
  text: readFileSync(file, "utf8"),
}));

const sources = read(SOURCE_DIRS);
const e2eSources = read(E2E_DIRS).filter(({ file }) => file !== "tests/e2e/app-keys.ts");

function offenders(
  scanned: { file: string; text: string }[],
  detect: (text: string, file: string) => Finding[],
  exceptions: Map<string, string>,
  exempt: (file: string) => boolean = () => false,
) {
  const all = scanned.filter(({ file }) => !exempt(file)).flatMap(({ file, text }) => detect(text, file).map((finding) => ({ file, ...finding })));
  return {
    violations: all.filter(({ file, rule }) => !exceptions.has(`${file} ${rule}`)).map(({ file, line, rule }) => `${file}:${line} ${rule}`),
    stale: [...exceptions.keys()].filter((key) => !all.some(({ file, rule }) => `${file} ${rule}` === key)),
  };
}

const isPlatformSource = (file: string) => PLATFORM_SOURCES.some((allowed) => file.startsWith(allowed));

describe("平台判断只有一处", () => {
  it("业务代码不直接判平台", () => {
    expect(offenders(sources, platformDetections, EXCEPTIONS, isPlatformSource).violations).toEqual([]);
  });

  it("例外都还用得上（删掉判断时同步删例外）", () => {
    expect(offenders(sources, platformDetections, EXCEPTIONS, isPlatformSource).stale).toEqual([]);
  });

  it("E2E 按应用认定的平台按键（经 tests/e2e/app-keys.ts），例外都还用得上", () => {
    expect(offenders(e2eSources, e2eKeyChoices, E2E_EXCEPTIONS)).toEqual({ violations: [], stale: [] });
  });

  it("平台族只从目录入口导入：各平台类在 index.ts 装配，绕过它 `HostPlatform.of` 拿不到平台", () => {
    const deep = /from\s+["'][^"']*host-platform\/(host-platform|posix-platform|mac-platform|linux-platform|windows-platform)["']/;
    const deepImports = sources
      .filter(({ file }) => !file.startsWith("electron/shared/host-platform/"))
      .flatMap(({ file, text }) => text.split("\n").flatMap((line, index) => (deep.test(line) ? [`${file}:${index + 1}`] : [])));
    expect(deepImports).toEqual([]);
  });
});

describe("守卫认得出各种绕过写法", () => {
  const rules = (text: string) => platformDetections(text).map(({ rule }) => rule).sort();

  it.each([
    ["process.platform", 'const mac = process.platform === "darwin";', ["process.platform", "platform-id-comparison"]],
    ["方括号读 process.platform", 'const p = process["platform"];', ["process.platform"]],
    ["globalThis 前缀", "const p = globalThis.process.platform;", ["process.platform"]],
    ["navigator.platform", "const mac = /Mac/.test(navigator.platform);", ["navigator.platform"]],
    ["window.navigator.userAgent", "const ua = window.navigator.userAgent;", ["navigator.userAgent"]],
    ["userAgentData", "const p = navigator.userAgentData?.platform;", ["navigator.userAgentData"]],
    ["os 命名空间", 'import os from "node:os";\nconst p = os.platform();', ["os.platform()"]],
    ["os.type", 'import * as system from "os";\nconst p = system.type();', ["os.type()"]],
    ["os 具名导入", 'import { platform } from "node:os";', ["os.platform()"]],
    ["require 的 os", 'const os = require("os");\nos.platform();', ["os.platform()"]],
    ["平台 id 比较（右侧）", 'if (id !== "win32") run();', ["platform-id-comparison"]],
    ["平台 id 比较（左侧、括号）", 'const w = ("windows") == variant;', ["platform-id-comparison"]],
    ["变体名比较", 'const m = currentPlatform().variant === "mac";', ["platform-id-comparison"]],
    ["switch 分支", 'switch (id) {\n  case "linux":\n    break;\n}', ["platform-id-case"]],
    ["写死平台", 'const p = HostPlatform.of("darwin");', ["HostPlatform.of(literal)"]],
    ["手写主修饰键", "const toggle = event.metaKey || event.ctrlKey;", ["metaKey||ctrlKey"]],
    ["手写主修饰键（反序、括号、换行）", "const toggle = (e.ctrlKey)\n  || e.metaKey;", ["metaKey||ctrlKey"]],
    ["isMac 标志", "const isMac = detect();", ["isMac"]],
  ])("%s", (_name, text, expected) => {
    expect(rules(text)).toEqual([...expected].sort());
  });

  it.each([
    ["注释里的平台名", '// 在 "darwin" 上 process.platform 是 darwin\nconst a = 1;'],
    ["类型里的平台名", 'type Id = "darwin" | "win32" | "linux";'],
    ["其他字面量比较", 'const overlay = titleBar === "mac-overlay";'],
    ["问路径语法事实", 'const sep = platform.pathSyntax === "windows" ? "\\\\" : "/";'],
    ["问平台事实", "const toggle = currentPlatform().primaryModifierHeld(event);"],
    ["任一修饰键（不只主修饰键）", "const modified = event.metaKey || event.ctrlKey || event.altKey;"],
    ["按运行时传入的平台 id", "const p = HostPlatform.of(desktopHost.platform);"],
  ])("不误报：%s", (_name, text) => {
    expect(rules(text)).toEqual([]);
  });

  const keyRules = (text: string) => e2eKeyChoices(text).map(({ rule }) => rule).sort();

  it.each([
    ["ControlOrMeta 按键", 'await page.keyboard.press("ControlOrMeta+f");', ["ControlOrMeta"]],
    ["ControlOrMeta 点击", 'await row.click({ modifiers: ["ControlOrMeta"] });', ["ControlOrMeta"]],
    ["手写 Meta 组合", 'await page.keyboard.press("Meta+Alt+KeyB");', ["Meta"]],
    ["按机器选键", 'const undo = process.platform === "darwin" ? "Meta+z" : "Control+z";', ["platform-chosen-key", "Meta"]],
    ["页面里读 navigator", 'await page.evaluate(() => /Mac/.test(navigator.platform) ? "Meta" : "Control");', ["navigator.platform", "platform-chosen-key", "Meta"]],
  ])("E2E：%s", (_name, text, expected) => {
    expect(keyRules(text)).toEqual([...expected].sort());
  });

  it("过期例外报错：文件里已经没有那条写法", () => {
    const stale = offenders([{ file: "a.ts", text: "const ok = 1;" }], platformDetections, new Map([["a.ts process.platform", "理由"]])).stale;
    expect(stale).toEqual(["a.ts process.platform"]);
  });

  it("E2E 不误报：终端语义的字面按键、按机器选路径", () => {
    expect(keyRules('await page.keyboard.press("Control+C");')).toEqual([]);
    expect(keyRules('const python = process.platform === "win32" ? "python.exe" : "python";')).toEqual([]);
  });
});
