import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

/**
 * `@zcode/services` 根入口必须在浏览器可用：UI 从它导入值，根入口可达的任何模块一旦引用 Node
 * 内置模块，渲染进程启动即抛 `Module "node:path" has been externalized for browser compatibility`，
 * 整页白屏（2026-12-14 实测：highspeedCardService 引用了 Node 专用的 providers/sourceHeaders）。
 * Node 实现只能经 `@zcode/services/node` 暴露。
 *
 * 这里只走包内的运行时导入（相对路径与 `#src/*`），跳过纯类型导入；其它包的入口不在本检查内。
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const ENTRY = join(SRC, "index.ts");
const NODE_BUILTINS = new Set(builtinModules);

function isNodeBuiltin(specifier: string): boolean {
  return NODE_BUILTINS.has(specifier.replace(/^node:/u, "").split("/u", 1)[0] ?? "");
}

/**
 * 工作区包的 Node 子入口。它们本身就是 Node 专用实现（`@zcode/shared/node` 导出文件锁等），
 * 引用它们与直接引用 Node 内置模块等价；index.ts 里记过这个隐患（值导出会连带 fs/atomicFileUtils）。
 */
function isNodeOnlySubpath(specifier: string): boolean {
  return /^@zcode\/[a-z0-9-]+\/node$/u.test(specifier);
}

function isNodeOnly(specifier: string): boolean {
  return isNodeBuiltin(specifier) || isNodeOnlySubpath(specifier);
}

function resolveLocal(fromFile: string, specifier: string): string | undefined {
  const base = specifier.startsWith("#src/")
    ? join(SRC, specifier.slice("#src/".length))
    : resolve(dirname(fromFile), specifier);
  const withoutExtension = base.replace(/\.(js|mjs|cjs)$/u, "");
  for (const candidate of [
    base,
    `${withoutExtension}.ts`,
    `${withoutExtension}.tsx`,
    join(withoutExtension, "index.ts"),
  ]) {
    if (/\.d\.ts$/u.test(candidate)) continue;
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** 模块里会在运行时执行的导入：跳过 `import type`、纯类型命名导入与 `export type`。 */
function runtimeModuleSpecifiers(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const specifiers: string[] = [];
  const namedBindingsAreTypeOnly = (bindings: ts.NamedImportBindings | undefined) =>
    !!bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly);
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const typeOnly =
        clause?.isTypeOnly === true ||
        (!!clause && !clause.name && namedBindingsAreTypeOnly(clause.namedBindings));
      if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const typeOnly =
        node.isTypeOnly === true ||
        (!!node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.length > 0 &&
          node.exportClause.elements.every((element) => element.isTypeOnly));
      if (!typeOnly) specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

function describeChain(parents: Map<string, { file: string; specifier: string }>, file: string) {
  const chain: string[] = [];
  for (let cursor = file; cursor; cursor = parents.get(cursor)?.file ?? "") {
    const edge = parents.get(cursor);
    chain.push(
      `${relative(SRC, cursor).replace(/\\/gu, "/")}${edge ? `  <--  ${edge.specifier}` : "  (入口)"}`,
    );
  }
  return chain.reverse().join("\n");
}

describe("@zcode/services 根入口的浏览器可用性", () => {
  it("根入口可达的包内模块都不引用 Node 内置模块或 Node 子入口", () => {
    const parents = new Map<string, { file: string; specifier: string }>();
    const seen = new Set<string>([ENTRY]);
    const queue = [ENTRY];
    const violations: string[] = [];
    while (queue.length > 0) {
      const file = queue.shift()!;
      for (const specifier of runtimeModuleSpecifiers(file)) {
        if (isNodeOnly(specifier)) {
          violations.push(`${specifier}\n${describeChain(parents, file)}`);
          continue;
        }
        const target = resolveLocal(file, specifier);
        if (!target || seen.has(target)) continue;
        seen.add(target);
        parents.set(target, { file, specifier });
        queue.push(target);
      }
    }
      expect(violations, `根入口可达的模块引用了 Node 专用依赖：\n${violations.join("\n\n")}`).toEqual([]);
    expect(seen.size).toBeGreaterThan(1);
  });
});
