import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { AnalysisWorkspace } from "@forma-language/core/analysis";
import { findReferences, kernelNameKind } from "@forma-language/core/editor";
import { effectCombinators, effectCoreFormNames, isReservedEffectIdentifier } from "@forma-language/core/mechanics";
import type { Node } from "typescript-7/ast";
import type { TypeScriptProjection } from "./typescript-mapper.js";

export interface MapperRenameRequest {
  readonly fileName: string;
  readonly source: string;
  readonly offset: number;
  readonly newName: string;
  /** Complete list of direct importers in the host's scope, including unsaved text. */
  readonly importers: readonly { readonly fileName: string; readonly source: string }[];
  /** Permit loading the project's TypeScript 7.1 parser. */
  readonly runExternalCode: true;
}

type Edit = { fileName: string; start: number; end: number; expected: string; newText: string };

function exportedAt(projection: TypeScriptProjection, offset: number) {
  if (!projection.code) throw new Error(projection.diagnostics[0]?.messageText ?? "Invalid program");
  const mapping = projection.mappings.find(([start, , source]) => start < projection.code!.length && source === offset);
  if (!mapping) throw new Error("Rename requires an exported define");
  return projection.code.slice(mapping[0], mapping[0] + mapping[1]);
}

// Preserve every TypeScript local binding. Only change the imported side of
// named imports. A host supplies the scope, no project discovery or disk edits.
function importEdits(root: string, target: string, request: MapperRenameRequest, before: string, after: string) {
  const load = createRequire(resolve(root, "package.json"));
  if (!load("typescript/package.json").version.startsWith("7.1.")) {
    throw new Error("Install TypeScript 7.1 in the project to plan import edits");
  }
  const { API }: typeof import("typescript-7/sync") = load("typescript/sync");
  const is: typeof import("typescript-7/ast/is") = load("typescript/ast/is");
  const { NodeFlags }: typeof import("typescript-7/ast") = load("typescript/ast");
  const api = new API();
  const edits: Edit[] = [];
  const seen = new Set([target]);
  try {
    for (const importer of request.importers) {
      const fileName = resolve(root, importer.fileName);
      if (seen.has(fileName)) throw new Error("Duplicate rename input " + fileName);
      seen.add(fileName);
      const source = importer.source;
      const parsed = api.createSourceFile(fileName, source);
      try {
        let found = false;
        const matches = (node: Node | undefined) => node && is.isStringLiteralLikeNode(node) &&
          node.text.startsWith(".") && resolve(dirname(fileName), node.text) === target;
        function visit(node: Node) {
          if (node.flags & NodeFlags.ThisNodeHasError) throw new Error("Invalid TypeScript in " + fileName);
          if ((is.isExportDeclaration(node) && matches(node.moduleSpecifier)) ||
              (is.isCallExpression(node) && (is.isImportExpression(node.expression) ||
                node.expression.getText() === "require") && matches(node.arguments[0])) ||
              (is.isImportTypeNode(node) && is.isLiteralTypeNode(node.argument) && matches(node.argument.literal))) {
            throw new Error("Rename requires direct named imports in " + fileName);
          }
          if (is.isImportDeclaration(node) && matches(node.moduleSpecifier)) {
            const bindings = node.importClause?.namedBindings;
            if (bindings && !is.isNamedImports(bindings)) throw new Error("Unsupported namespace import in " + fileName);
            for (const specifier of bindings?.elements ?? []) {
              const name = specifier.propertyName ?? specifier.name;
              if (name.text !== before) continue;
              if (source.slice(name.getStart(), name.end) !== before) throw new Error("Unsupported escaped import in " + fileName);
              found = true;
              edits.push({ fileName, start: name.getStart(), end: name.end, expected: before,
                newText: specifier.propertyName ? after : after + " as " + before });
            }
          }
          node.forEachChild(visit);
        }
        visit(parsed.sourceFile);
        if (!found) throw new Error("No direct relative named import of " + before + " in " + fileName);
      } finally { parsed.dispose(); }
    }
  } finally { api.close(); }
  return edits;
}

export function planValueRename(root: string, path: string, program: string, request: MapperRenameRequest,
  project: (source: string) => TypeScriptProjection) {
  if (request.runExternalCode !== true) throw new Error("Only enable runExternalCode for trusted TypeScript projects");
  const workspace = new AnalysisWorkspace();
  workspace.setDocument(path, program);
  const index = workspace.symbols();
  const { definition } = findReferences(index, { sourceId: path, offset: request.offset });
  if (!definition || definition.scope !== "global" || definition.form !== "define") {
    throw new Error("Rename requires an exported define");
  }
  const { newName } = request;
  // A builtin may lower specially even when a user declaration of the
  // same spelling passes the checker. Guard both sides of a rename.
  for (const name of [definition.name, newName]) {
    if (name === "nil" || kernelNameKind(name) || effectCombinators.has(name) || effectCoreFormNames.includes(name)) {
      throw new Error("Reserved Forma name " + name);
    }
  }
  const before = exportedAt(project(program), definition.span.start);
  const result = workspace.rename(path, request.offset, newName);
  if (!result.ok) throw new Error(result.message);
  if (definition.name !== newName && (index.definitions.some(d => d.name === newName) ||
    index.references.some(r => r.name === newName))) throw new Error("Potential capture of " + newName);
  const edits = result.edits.map(({ span, newText }): Edit => ({
    fileName: path, start: span.startOffset, end: span.endOffset, expected: definition.name, newText,
  })).sort((a, b) => b.start - a.start);
  let changed = program;
  let offset = definition.span.start;
  for (const { start, end, expected, newText } of edits) {
    if (program.slice(start, end) !== expected) throw new Error("Cannot edit a synthetic reference");
    changed = changed.slice(0, start) + newText + changed.slice(end);
    if (start < definition.span.start) offset += newText.length - expected.length;
  }
  const after = exportedAt(project(changed), offset);
  for (const identifier of [before, after]) {
    if (isReservedEffectIdentifier(identifier)) throw new Error("Reserved generated identifier " + identifier);
  }
  if (before !== after && request.importers.length) edits.push(...importEdits(root, path, request, before, after));
  edits.sort((a, b) => a.fileName === b.fileName ? b.start - a.start : a.fileName < b.fileName ? -1 : 1);
  return { before, after, edits };
}
