/**
 * Lower SExpr -> CoreExpr — entry point.
 *
 * Desugars Lisp surface syntax into the typed core IR:
 *  - (fn [params] body...) -> Lam { params, body: Do(exprs) }
 *  - (let [x e ...] body...) -> Let { bindings, body }
 *  - (define name expr) -> Def { name, expr }
 *  - (if c t e) -> If { cond, then, else }
 *  - (do e1 e2 ...) -> nested Let or last expr
 *  - {k1 v1 k2 v2} -> Record
 *  - (get rec :label) -> Get
 *  - (f args...) -> App
 *  - symbols -> Var
 *  - literals -> Lit
 *
 * Sugar forms (not, when, cond, and, or, ->, ->>) are expanded at the
 * SExpr level by expand.ts BEFORE lowering, so the lowerer only handles
 * core forms.
 */
import { normalizeEffectProgram,head,name,list,sym } from "../surface/effect.js";
import type { SExpr } from "../reader/index.js";
import type { CoreExpr } from "./core-expr.js";
import { CDef, CDefLayer, CTypeDef } from "./core-expr.js";
import { parseUnifiedForm } from "../surface/form.js";
import { typeDefinition } from "../surface/type-alias.js";
import { InferenceError } from "./errors.js";
import type { DSLTypeProvider } from "./dsl-provider.js";
import { defaultBuiltins } from "../builtins/index.js";
import { expandKernelExprsSync } from "../evaluator/frontend.js";
import type { Env } from "../Env.js";
import { stripLatticeFormsForRuntime } from "./info-flow.js";
import {
  lower,
  setDslProvider,
  setInternalBindingCounter,
  getInternalBindingCounter,
  getDslProvider,
  spanOf,
} from "./lower-core.js";
import { parseTypeExpr, setAllowNullaryFnType } from "./type-parser.js";
import { collectMacroNames } from "./typed-macros.js";

// Re-export for consumers
export { lower } from "./lower-core.js";
export { parseTypeExpr } from "./type-parser.js";

// ---------------------------------------------------------------------------
// Program lowering with type signature support
// ---------------------------------------------------------------------------

/**
 * Check if an SExpr is a canonical type signature form (: name Type).
 */
function isTypeSig(expr: SExpr): expr is SExpr & { _tag: "List" } {
  return (
    expr._tag === "List" &&
    expr.items.length === 3 &&
    expr.items[0]?._tag === "Sym" &&
    expr.items[0].name === ":" &&
    expr.items[1]?._tag === "Sym"
  );
}

/**
 * Check if an SExpr is a canonical define form (define name expr).
 */
function isDef(expr: SExpr): expr is SExpr & { _tag: "List" } {
  return (
    expr._tag === "List" &&
    expr.items.length >= 3 &&
    expr.items[0]?._tag === "Sym" &&
    (expr.items[0].name === "define" || expr.items[0].name === "__operation" || expr.items[0].name === "__layer")
  );
}

export interface LowerProgramOptions {
  /** Macros visible to the program, such as those its preludes define. Kernel macros are always visible. */
  readonly macroEnv?: Env | undefined;
  readonly includePrelude?: boolean | undefined;
  /** Types visible to the program's forms besides its own, such as imported `:ir` types. */
  readonly types?: ReadonlyMap<string, SExpr> | undefined;
  /** Type declarations from other modules, used for implicit `Some`/`None` filling. */
  readonly contextTypes?: readonly SExpr[] | undefined;
  /** Enable Effect-program lowering rules (nullary `(-> R)` types, strict `cond` `:else` ordering). */
  readonly effectMode?: boolean | undefined;
}

export function lowerProgram(
  rawExprs: readonly SExpr[],
  dslProvider?: DSLTypeProvider,
  options: LowerProgramOptions = {},
): CoreExpr[] {
  const exprs = stripLatticeFormsForRuntime(rawExprs);
  if (options.effectMode) {
    for (const expr of exprs) validateCondOrder(expr);
  }
  const prevNullaryFn = setAllowNullaryFnType(Boolean(options.effectMode));
  const prevProvider = getDslProvider();
  const prevInternalBindingCounter = getInternalBindingCounter();
  setDslProvider(dslProvider);
  setInternalBindingCounter(0);

  try {
    const formTypes = new Map(options.types);
    const localTypes = new Set<string>();
    for (const expr of exprs) {
      const entry = typeDefinition(expr);
      if (!entry) continue;
      const [typeName, body] = entry;
      // Effect projection emits one schema per name. A later declaration must
      // not silently change the type used to check values of the first schema.
      if (options.effectMode && localTypes.has(typeName)) {
        throw new InferenceError({
          details: { code: "typecheck/lower" },
          message: `Duplicate type declaration for '${typeName}'`,
          origin: { nodeId: `type:${expr.loc.start}`, kind: "type", span: spanOf(expr) },
        });
      }
      localTypes.add(typeName);
      formTypes.set(typeName, body);
    }
    const effectModule = exprs.some(e => ["service","layer"].includes(head(e) ?? ""));
    const signatures = new Map(exprs.flatMap(e=>head(e)===":" && e._tag === "List" ? [[name(e.items[1])!,e.items[2]!] as const] : []));
    const normalized = effectModule ? normalizeEffectProgram(exprs).map((e, i)=>{
      if (["class", "error"].includes(head(exprs[i]) ?? "")) return exprs[i]!;
      if (head(e)==="__operation" && e._tag === "List" && e.items[2]?._tag === "Vector" && !e.items[2].items.length && head(signatures.get(name(e.items[1])!))==="Effect") return list(e,[sym(e,"define"),e.items[1]!,e.items.length === 4 ? e.items[3]! : list(e,[sym(e,"do"),...e.items.slice(3)])]);
      return e;
    }) : exprs;
    const expanded = expandKernelExprsSync(normalized, {
      builtins: defaultBuiltins,
      ...(options.includePrelude === false ? {includePrelude:false} : {}),
      ...(options.macroEnv ? { env: options.macroEnv } : {}),
      ...(options.contextTypes?.length ? { contextTypes: options.contextTypes } : {}),
    }).expanded;

    const parsedSignatures = new Map<string, ReturnType<typeof parseTypeExpr>>();
    const signatureSources = new Map<string, SExpr>();
    const definitions = new Set<string>(collectMacroNames(normalized));
    for (const expr of expanded) {
      if (isTypeSig(expr)) {
        const name = expr.items[1]!;
        if (name._tag !== "Sym") throw new InferenceError({ message: "Signature name must be a symbol" });
        if (parsedSignatures.has(name.name)) throw new InferenceError({ details:{code:"typecheck/lower"}, message: `Duplicate signature for '${name.name}'`, origin:{nodeId:`signature:${expr.loc.start}`,kind:"signature",span:spanOf(expr)} });
        parsedSignatures.set(name.name, parseTypeExpr(expr.items[2]!));
        signatureSources.set(name.name, expr);
      }
      if (isDef(expr) && expr.items[1]?._tag === "Sym") definitions.add(expr.items[1].name);
    }
    if (!options?.effectMode) {
      for (const [name, expr] of signatureSources) if (!definitions.has(name)) throw new InferenceError({ details:{code:"typecheck/lower"}, message: `Type signature for '${name}' has no matching definition`, origin:{nodeId:`signature:${expr.loc.start}`,kind:"signature",span:spanOf(expr)} });
    }
    const result: CoreExpr[] = [];
    for (const expr of expanded) {
      if (isTypeSig(expr)) continue;
      if (isDef(expr) && expr.items[1]?._tag === "Sym" && dslProvider?.isMetaDefinition?.(expr.items[1].name)) continue;
      if (["__form-descriptor", "__form-hook", "__elaboration"].includes(head(expr) ?? "")) continue;
      if (head(expr) === "form") {
        const descriptor = parseUnifiedForm(expr, formTypes)!;
        result.push(CTypeDef({start:expr.loc.start,end:expr.loc.end},descriptor.name,undefined,undefined,undefined,"form"));
        continue;
      }
      const lowered = lower(expr);
      const annotation =
        lowered._tag === "Def" || lowered._tag === "DefLayer" ? parsedSignatures.get(lowered.name) : undefined;
      result.push(
        lowered._tag === "Def" && annotation
          ? CDef(lowered.span, lowered.name, lowered.expr, annotation)
          : lowered._tag === "DefLayer" && annotation
            ? CDefLayer(lowered.span, lowered.name, lowered.body, annotation)
            : lowered,
      );
    }

    return result;
  } finally {
    // Restore previous provider (for safety in nested calls)
    setDslProvider(prevProvider);
    setInternalBindingCounter(prevInternalBindingCounter);
    setAllowNullaryFnType(prevNullaryFn);
  }
}

function validateCondOrder(expr: SExpr): void {
  if (expr._tag === "Vector") {
    for (const item of expr.items) validateCondOrder(item);
    return;
  }
  if (expr._tag === "Map") {
    for (const [, v] of expr.pairs) validateCondOrder(v);
    return;
  }
  if (expr._tag !== "List" || expr.items.length === 0) return;
  const h = head(expr);
  if (h === "quote" || h === "quasiquote") return;
  if (h === "cond") {
    const clauses = expr.items.slice(1);
    for (let i = 0; i < clauses.length; i += 2) {
      const test = clauses[i];
      const isAlwaysTrue =
        (test?._tag === "Sym" && test.name === ":else") ||
        (test?._tag === "Bool" && test.value === true);
      if (isAlwaysTrue && i + 2 < clauses.length) {
        throw new InferenceError({
          message: "An always-true cond clause (:else or true) must come last.",
          origin: { nodeId: `cond:${test!.loc.start}`, kind: "cond", span: spanOf(test!) },
          details: { code: "mechanics/cond-else" },
        });
      }
    }
  }
  for (const item of expr.items) validateCondOrder(item);
}
