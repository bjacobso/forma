import type { DeclarationSyntax } from "@forma-language/core/descriptor";
import type { WorkspaceDeclaration, WorkspaceSnapshot } from "./workspace.js";

type Shape = Readonly<Record<string, "one" | "optional" | "many">>;
type Hole<M> = M extends "many" ? readonly DeclarationSyntax[]
  : M extends "optional" ? DeclarationSyntax | undefined : DeclarationSyntax;
type Holes<S extends Shape> = { readonly [K in keyof S]: Hole<S[K]> };

/** Select named children without discarding spans or truncating repeated holes. */
export function projectHoles<const S extends Shape>(syntax: DeclarationSyntax, shape: S): Holes<S> {
  return Object.fromEntries(Object.entries(shape).map(([name, mode]) => {
    const items = Object.hasOwn(syntax.holes, name) ? syntax.holes[name]! : [];
    if (mode === "many") return [name, items];
    if (mode !== "one" && mode !== "optional") throw new TypeError("Invalid hole mode for " + name);
    if (items.length > 1 || (mode === "one" && !items.length)) {
      const { sourceId, startOffset } = syntax.span;
      throw new TypeError(`${sourceId}:${startOffset} expected ${mode} hole '${name}', got ${items.length}`);
    }
    return [name, items[0]];
  })) as Holes<S>;
}

type Projection<S extends Record<string, Shape>> = {
  [K in keyof S]: { readonly formName: K; readonly holes: Holes<S[K]>; readonly declaration: WorkspaceDeclaration };
}[keyof S];

/** Project the requested forms in workspace order. Other forms are skipped. */
export function projectForms<const S extends Record<string, Shape>>(
  snapshot: WorkspaceSnapshot, shapes: S,
): Projection<S>[] {
  if (!snapshot.ok) throw new Error("Cannot project a failed workspace check");
  const result: Projection<S>[] = [];
  for (const declaration of snapshot.declarations) {
    const { formName, syntax } = declaration;
    if (!syntax || !formName) throw new TypeError("Expected checked forms. Create the workspace with includeSyntax: true");
    if (!Object.hasOwn(shapes, formName)) continue;
    const holes = projectHoles(syntax, shapes[formName]!);
    result.push({ formName, holes, declaration } as Projection<S>);
  }
  return result;
}
