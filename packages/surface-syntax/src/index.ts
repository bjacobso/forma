/**
 * Source location for error reporting
 */
export interface Loc {
  readonly sourceId?: string;
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly col: number;
}

/**
 * S-expression AST node types
 */
export type SExpr = List | Vector | SMap | SSet | Sym | Str | Num | Bool | ErrorNode;

export interface List {
  readonly _tag: "List";
  readonly items: readonly SExpr[];
  readonly loc: Loc;
}

export interface Vector {
  readonly _tag: "Vector";
  readonly items: readonly SExpr[];
  readonly loc: Loc;
}

export interface SMap {
  readonly _tag: "Map";
  readonly pairs: readonly (readonly [SExpr, SExpr])[];
  readonly loc: Loc;
}

export interface SSet {
  readonly _tag: "Set";
  readonly items: readonly SExpr[];
  readonly loc: Loc;
}

export interface Sym {
  readonly _tag: "Sym";
  readonly name: string;
  readonly loc: Loc;
}

export interface Str {
  readonly _tag: "Str";
  readonly value: string;
  readonly loc: Loc;
}

export interface Num {
  readonly _tag: "Num";
  readonly numericKind?: "int" | "float";
  readonly value: number;
  readonly loc: Loc;
}

export interface Bool {
  readonly _tag: "Bool";
  readonly value: boolean;
  readonly loc: Loc;
}

/**
 * Error node for parse errors (used in error-recovering parser)
 */
export interface ErrorNode {
  readonly _tag: "Error";
  readonly message: string;
  readonly loc: Loc;
}

export const head = (e: SExpr | undefined): string | undefined => e?._tag === "List" ? name(e.items[0]) : undefined;
export const name = (e: SExpr | undefined): string | undefined => e?._tag === "Sym" ? e.name : undefined;
export const sym = (e: SExpr, n: string): SExpr => ({ _tag: "Sym", name: n, loc: e.loc });
export const list = (e: SExpr, items: readonly SExpr[]): SExpr => ({ _tag: "List", items, loc: e.loc });
export const vector = (e: SExpr, items: readonly SExpr[]): SExpr => ({ _tag: "Vector", items, loc: e.loc });

/** Compiler services a lowering pass may use without importing the compiler. */
export interface LoweringContext {
  readonly surfaceError: (message: string, at: SExpr) => Error;
  readonly stripTypeMetadata: (type: SExpr, keep?: ReadonlySet<string>) => SExpr;
  readonly patternBindings: (pattern: SExpr | undefined) => readonly string[];
}

export interface DomainLowering {
  readonly declarations?: (forms: readonly SExpr[], authorForms: readonly SExpr[], context: LoweringContext) => readonly SExpr[];
  readonly effects?: (forms: readonly SExpr[], context: LoweringContext) => readonly SExpr[];
}

/** Compose in declaration order, preserving identity for untouched syntax. */
export function composeLowerings(context: LoweringContext, ...passes: readonly DomainLowering[]) {
  return {
    declarations(forms: readonly SExpr[], authorForms: readonly SExpr[] = []) {
      return passes.reduce((current, pass) => pass.declarations?.(current, authorForms, context) ?? current, forms);
    },
    effects(forms: readonly SExpr[]) {
      return passes.reduce((current, pass) => pass.effects?.(current, context) ?? current, forms);
    },
  };
}
