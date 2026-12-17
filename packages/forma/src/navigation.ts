import { FormDescriptorRegistry, formShape, matchFormSyntax, type FormDescriptor } from "@forma-language/core/descriptor";
import { hasTopLevelModuleForms } from "@forma-language/core/modules";
import { parse, toSExprMany, type SExpr } from "@forma-language/core/reader";
import type { LanguageBatchSource } from "@forma-language/host";
import type { WorkspaceSnapshot } from "./workspace.js";

export interface WorkspaceSymbol {
  readonly path: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly name: string;
  readonly kind: string;
  readonly form: string;
  readonly syntax: string;
  readonly doc?: string;
  readonly identity: string;
  readonly role: "declaration" | "reference";
  readonly owner?: string;
}

function symbol(expr?: SExpr) {
  return expr?._tag === "Sym" ? expr.name : undefined;
}

function head(expr: SExpr) {
  return expr._tag === "List" ? symbol(expr.items[0]) : undefined;
}

/** Only interpret slots classified by the prelude. Arbitrary expressions are opaque. */
export function indexResources(forms: readonly FormDescriptor[], inputs: readonly LanguageBatchSource[]) {
  const registry = new FormDescriptorRegistry();
  for (const form of forms) registry.register(form);
  const symbols: WorkspaceSymbol[] = [];
  let hasModules = false;
  for (const { path, source } of inputs) {
    const parsed = parse(source);
    if (parsed.errors.length) continue;
    const exprs = toSExprMany(parsed.redTree, path);
    if (hasTopLevelModuleForms(source, exprs)) {
      hasModules = true;
      continue;
    }
    function visit(expr: SExpr, parent?: string) {
      const form = registry.get(head(expr) ?? "");
      if (!form?.surface) return;
      let values: ReadonlyMap<string, SExpr>;
      try {
        values = matchFormSyntax(form.surface, expr);
      } catch {
        // Malformed calls are diagnosed by emission. Never guess argument positions.
        return;
      }
      const start = symbols.length;
      let owner = parent;
      const children: SExpr[] = [];
      function bind(type: SExpr, value: SExpr, hole: string) {
        if (type._tag === "List" && type.items[1]) {
          const tag = head(type);
          const item = type.items[1];
          if (tag === "Option") return bind(item, value, hole);
          if (tag === "List" && (value._tag === "List" || value._tag === "Vector")) {
            for (const child of value.items) bind(item, child, hole);
            return;
          }
          const kind = symbol(item);
          const name = symbol(value);
          if ((tag === "Declares" || tag === "Refers") && kind && name && !name.startsWith(":")) {
            const identity = JSON.stringify([kind, name]);
            if (tag === "Declares") owner ??= identity;
            symbols.push({
              path, startOffset: value.loc.start, endOffset: value.loc.end,
              name, kind, identity, form: form!.name, syntax: formShape(form!.name, form!.surface!), ...(form!.doc && { doc: form!.doc }),
              role: tag === "Declares" ? "declaration" : "reference",
            });
            return;
          }
        }
        if (registry.getChildForms(form!.name, hole).some(f => f.name === head(value))) children.push(value);
      }
      for (const [hole, type] of form.surface.holes) {
        const value = values.get(hole);
        if (value) bind(type, value, hole);
      }
      if (owner) for (let i = start; i < symbols.length; i++) symbols[i] = { ...symbols[i]!, owner };
      for (const child of children) visit(child, owner);
    }
    for (const expr of exprs) visit(expr);
  }
  return { symbols, hasModules };
}

export function symbolAt(snapshot: WorkspaceSnapshot, path: string, offset: number) {
  return snapshot.symbols.find(s => s.path === path && s.startOffset <= offset && offset < s.endOffset);
}

export function definitionAt(snapshot: WorkspaceSnapshot, path: string, offset: number) {
  const target = symbolAt(snapshot, path, offset);
  if (!target) return;
  const matches = snapshot.symbols.filter(s => s.role === "declaration" && s.identity === target.identity);
  return matches.length === 1 ? matches[0] : undefined;
}

export function referencesAt(snapshot: WorkspaceSnapshot, path: string, offset: number) {
  const target = definitionAt(snapshot, path, offset);
  return snapshot.symbols.filter(s => s.role === "reference" && s.identity === target?.identity);
}

export function completionsAt(snapshot: WorkspaceSnapshot, path: string, offset: number) {
  const target = symbolAt(snapshot, path, offset);
  return target?.role === "reference"
    ? snapshot.symbols.filter(s => s.role === "declaration" && s.kind === target.kind) : [];
}

export function renameAt(snapshot: WorkspaceSnapshot, path: string, offset: number, newText: string) {
  const target = definitionAt(snapshot, path, offset);
  if (!snapshot.ok || !target || snapshot.hasModules) throw new Error("Rename requires a valid, unambiguous shared declaration");
  const parsed = parse(newText);
  const names = parsed.errors.length ? [] : toSExprMany(parsed.redTree);
  if (!newText || newText.startsWith(":") || newText === "nil" || names.length !== 1 || symbol(names[0]) !== newText)
    throw new Error("Expected one non-keyword symbol");
  if (snapshot.symbols.some(s => s.role === "declaration" && s.name === newText && s.identity !== target.identity))
    throw new Error("Conflicting declaration " + newText);
  return snapshot.symbols.filter(s => s.identity === target.identity)
    .map(({ path, startOffset, endOffset }) => ({ path, startOffset, endOffset, newText }));
}
