import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const parse = (file: string) => ts.createSourceFile(file, readFileSync(path.join(ROOT, file), "utf8"), ts.ScriptTarget.Latest, true);

function files(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const file = `${dir}/${entry.name}`;
    return entry.isDirectory() ? files(file) : /\.tsx?$/.test(file) ? [file] : [];
  });
}

/** 所有以 messageId 为目标的命令只能从消息操作边界导入，新增命令自动纳入，不维护命令名清单。 */
it("message commands are only imported by the shared action owner", () => {
  const commands = new Set(parse("lib/assistant/session-commands.ts").statements.flatMap(node =>
    ts.isFunctionDeclaration(node) && node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)
      && node.parameters.some(parameter => parameter.name.getText() === "messageId") && node.name ? [node.name.text] : []));
  expect(commands.size).toBeGreaterThan(0);
  const violations: string[] = [];
  for (const file of [...files("components"), ...files("lib")]) {
    if (file === "lib/assistant/message-actions.ts") continue;
    for (const node of parse(file).statements) {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) || !node.moduleSpecifier
        || !ts.isStringLiteral(node.moduleSpecifier) || !/(^|\/)session-commands$/.test(node.moduleSpecifier.text)) continue;
      const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
      if (!bindings || ts.isNamespaceImport(bindings) || ts.isNamespaceExport(bindings)
        || bindings.elements.some(element => commands.has((element.propertyName ?? element.name).text))) violations.push(file);
    }
  }
  expect(violations).toEqual([]);
});
