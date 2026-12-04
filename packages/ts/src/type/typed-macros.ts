/**
 * Typed Macros: `Expr T` signatures and definition-time staged quasiquote checking.
 *
 * Untyped `(macro ...)` declarations (without an `Expr`-typed `:` signature)
 * are untouched and continue to work identically.
 *
 * When a `(macro (name p1 ...) body)` declaration carries an explicit `:`
 * signature using `Expr`, e.g.:
 *   (: when (-> (Expr Bool) (Expr a) (Expr (Option a))))
 *   (macro (when test body) `(if ~test (Some ~body) None))
 *
 * we check the macro body at definition time — even when the macro has zero
 * call sites — by switching from meta-level checking to object-level HM/Effect
 * inference inside quasiquote templates, resolving unquoted parameters
 * `~x` via `x : (Expr T)` -> object-level `T`, and recording inferred node
 * types in `InferContext` (`nodeTypes` + `hookNodes`) so editor/hover
 * inspection sees types inside `` `(...) ``.
 */
import { Effect, Ref } from "effect";
import type { SExpr } from "../reader/index.js";
import type { CoreExpr, Span, TypeExpr } from "./core-expr.js";
import { CVar } from "./core-expr.js";
import type { Type, Row } from "./types.js";
import { TCon, mono, showType } from "./types.js";
import type { TypeEnv } from "./substitution.js";
import { applyEnv, applyType } from "./substitution.js";
import { InferContext } from "./context.js";
import { InferenceError } from "./errors.js";
import { parseTypeExpr } from "./type-parser.js";
import { lower, spanOf } from "./lower-core.js";
import { checkExpr } from "./check-expr.js";
import { assignType } from "./assign.js";
import { inferExpr, isTypeVar, originOf, typeExprToType } from "./infer-core.js";
import { withAmbientEffectScope } from "./effect-helpers.js";
import {
  checkOperationalEffectAgainst,
  extractOperationalEffect,
  validateEffectSignature,
} from "./effect-sets.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface TypedMacroParam {
  readonly name: string;
  readonly span: Span;
}

export interface TypedMacroDecl {
  readonly name: string;
  readonly params: readonly TypedMacroParam[];
  readonly restParam?: TypedMacroParam | undefined;
  readonly body: SExpr;
  readonly signature?: TypeExpr | undefined;
  readonly signatureError?: InferenceError | undefined;
  readonly signatureSpan: Span;
  readonly macroSpan: Span;
}

// ---------------------------------------------------------------------------
// Helpers: recognizing macro definitions and Expr types
// ---------------------------------------------------------------------------

/** Return the declared name if `expr` is a top-level `(macro ...)` or `(__macro ...)` form. */
export function macroDefName(expr: SExpr): string | undefined {
  if (expr._tag !== "List" || expr.items.length < 3) return undefined;
  const head = expr.items[0];
  if (head?._tag !== "Sym") return undefined;
  if (head.name === "macro") {
    const pattern = expr.items[1];
    if (pattern?._tag === "List" && pattern.items[0]?._tag === "Sym") {
      return pattern.items[0].name;
    }
    return undefined;
  }
  if (head.name === "__macro" && expr.items.length >= 4 && expr.items[1]?._tag === "Sym") {
    return expr.items[1].name;
  }
  return undefined;
}

/** Collect all top-level macro names defined in `exprs`. */
export function collectMacroNames(exprs: readonly SExpr[]): ReadonlySet<string> {
  const names = new Set<string>();
  for (const expr of exprs) {
    const name = macroDefName(expr);
    if (name !== undefined) names.add(name);
  }
  return names;
}

/** Return true if a TypeExpr mentions the `Expr` type constructor. */
export function hasExprType(texpr: TypeExpr): boolean {
  switch (texpr._tag) {
    case "TESym":
      return false;
    case "TEFun":
      return texpr.params.some(hasExprType) || hasExprType(texpr.ret);
    case "TEApp":
      if (texpr.con._tag === "TESym" && texpr.con.name === "Expr") return true;
      return hasExprType(texpr.con) || texpr.args.some(hasExprType);
    case "TERow":
      return texpr.fields.some((f) => hasExprType(f.type));
    case "TERowOp":
      return texpr.operands.some(hasExprType);
    case "TEVariant":
      return texpr.cases.some((c) => c.payload !== undefined && hasExprType(c.payload));
    case "TEMatch":
      return texpr.arms.some((arm) => hasExprType(arm.type));
  }
}

/** Extract `T` from `(Expr T)`, or `undefined` if `t` is not an `Expr` type. */
export function extractExprInner(t: Type): Type | undefined {
  if (
    t._tag === "TApp" &&
    t.con._tag === "TCon" &&
    t.con.name === "Expr" &&
    t.args.length === 1
  ) {
    return t.args[0]!;
  }
  return undefined;
}

function parseMacroParams(
  rawParams: readonly SExpr[],
): { readonly params: readonly TypedMacroParam[]; readonly restParam?: TypedMacroParam | undefined } | undefined {
  const params: TypedMacroParam[] = [];
  let restParam: TypedMacroParam | undefined;

  for (let i = 0; i < rawParams.length; i++) {
    const item = rawParams[i]!;
    if (item._tag !== "Sym") return undefined;
    if (item.name === "&") {
      const next = rawParams[i + 1];
      if (!next || next._tag !== "Sym" || i + 2 !== rawParams.length) return undefined;
      restParam = { name: next.name, span: spanOf(next) };
      break;
    }
    const nextItem = rawParams[i + 1];
    if (
      nextItem?._tag === "Sym" &&
      nextItem.name === "..." &&
      i + 2 === rawParams.length
    ) {
      restParam = { name: item.name, span: spanOf(item) };
      break;
    }
    params.push({ name: item.name, span: spanOf(item) });
  }

  return { params, ...(restParam ? { restParam } : {}) };
}

/**
 * Extract all typed macro declarations (macros with an explicit `:` signature
 * involving `Expr`) from top-level raw SExprs, in source order.
 */
export function extractTypedMacroDecls(rawExprs: readonly SExpr[]): readonly TypedMacroDecl[] {
  const signatures = new Map<
    string,
    { readonly typeExpr?: TypeExpr | undefined; readonly error?: InferenceError | undefined; readonly span: Span }
  >();
  for (const expr of rawExprs) {
    if (
      expr._tag === "List" &&
      expr.items.length === 3 &&
      expr.items[0]?._tag === "Sym" &&
      expr.items[0].name === ":" &&
      expr.items[1]?._tag === "Sym"
    ) {
      try {
        const typeExpr = parseTypeExpr(expr.items[2]!);
        if (hasExprType(typeExpr)) {
          signatures.set(expr.items[1].name, { typeExpr, span: spanOf(expr.items[2]!) });
        }
      } catch (err) {
        if (err instanceof InferenceError) {
          signatures.set(expr.items[1].name, { error: err, span: spanOf(expr.items[2]!) });
        }
      }
    }
  }

  if (signatures.size === 0) return [];

  const decls: TypedMacroDecl[] = [];
  for (const expr of rawExprs) {
    if (expr._tag !== "List" || expr.items.length < 3 || expr.items[0]?._tag !== "Sym") continue;
    const headName = expr.items[0].name;

    let name: string | undefined;
    let rawParams: readonly SExpr[] | undefined;
    let bodyItems: readonly SExpr[] | undefined;

    if (headName === "macro" && expr.items[1]?._tag === "List" && expr.items[1].items[0]?._tag === "Sym") {
      name = expr.items[1].items[0].name;
      rawParams = expr.items[1].items.slice(1);
      bodyItems = expr.items.slice(2);
    } else if (
      headName === "__macro" &&
      expr.items.length >= 4 &&
      expr.items[1]?._tag === "Sym" &&
      expr.items[2]?._tag === "Vector"
    ) {
      name = expr.items[1].name;
      rawParams = expr.items[2].items;
      bodyItems = expr.items.slice(3);
    }

    if (!name || !rawParams || !bodyItems || bodyItems.length === 0) continue;
    const sig = signatures.get(name);
    if (!sig) continue;

    const parsedParams = parseMacroParams(rawParams);
    if (!parsedParams) continue;

    const body: SExpr =
      bodyItems.length === 1
        ? bodyItems[0]!
        : {
            _tag: "List",
            items: [{ _tag: "Sym", name: "do", loc: expr.loc }, ...bodyItems],
            loc: expr.loc,
          };

    decls.push({
      name,
      params: parsedParams.params,
      ...(parsedParams.restParam ? { restParam: parsedParams.restParam } : {}),
      body,
      ...(sig.typeExpr ? { signature: sig.typeExpr } : {}),
      ...(sig.error ? { signatureError: sig.error } : {}),
      signatureSpan: sig.span,
      macroSpan: spanOf(expr),
    });
  }

  return decls;
}

// ---------------------------------------------------------------------------
// Rigid / Skolem type variable collection
// ---------------------------------------------------------------------------

/**
 * Collect lowercase type variables in a TypeExpr so they can be instantiated
 * as rigid skolem constants (`TCon(name)`) during definition-time checking.
 * This prevents e.g. `(: bad (-> (Expr a) (Expr Int))) (macro (bad x) `(+ ~x 1))`
 * from unifying `a` with `Int`.
 */
function collectSignatureTypeVars(texpr: TypeExpr, out: Set<string>): void {
  switch (texpr._tag) {
    case "TESym":
      if (isTypeVar(texpr.name)) out.add(texpr.name);
      return;
    case "TEFun":
      for (const p of texpr.params) collectSignatureTypeVars(p, out);
      collectSignatureTypeVars(texpr.ret, out);
      return;
    case "TEApp":
      if (
        texpr.con._tag === "TESym" &&
        (texpr.con.name === "ErrorSet" || texpr.con.name === "RequirementSet")
      ) {
        // Effect set variables are already represented as rigid TCon(name).
        return;
      }
      collectSignatureTypeVars(texpr.con, out);
      for (const arg of texpr.args) collectSignatureTypeVars(arg, out);
      return;
    case "TERow":
      for (const f of texpr.fields) collectSignatureTypeVars(f.type, out);
      return;
    case "TERowOp":
      for (const op of texpr.operands) collectSignatureTypeVars(op, out);
      return;
  }
}

// ---------------------------------------------------------------------------
// Recording nodes for LSP / hover projection
// ---------------------------------------------------------------------------

/**
 * Push `root` into `ctx.hookNodes` so `analyzeLsp` collects all typed spans
 * inside quasiquote templates. Also push children of EffectDo/EffectFail/EffectCatch
 * nodes since `hm-lsp.ts`'s `collectNodes` does not traverse those variants.
 */
function collectExtraEffectChildren(node: CoreExpr, out: CoreExpr[]): void {
  switch (node._tag) {
    case "EffectDo":
      for (const b of node.bindings) {
        out.push(b.expr);
        collectExtraEffectChildren(b.expr, out);
      }
      out.push(node.body);
      collectExtraEffectChildren(node.body, out);
      return;
    case "EffectFail":
      out.push(node.payload);
      collectExtraEffectChildren(node.payload, out);
      return;
    case "EffectCatch":
      out.push(node.body);
      collectExtraEffectChildren(node.body, out);
      for (const arm of node.arms) {
        out.push(arm.handler);
        collectExtraEffectChildren(arm.handler, out);
      }
      return;
    case "Lam":
      collectExtraEffectChildren(node.body, out);
      return;
    case "App":
      collectExtraEffectChildren(node.fn, out);
      for (const arg of node.args) collectExtraEffectChildren(arg, out);
      return;
    case "Let":
      for (const b of node.bindings) collectExtraEffectChildren(b.expr, out);
      collectExtraEffectChildren(node.body, out);
      return;
    case "If":
      collectExtraEffectChildren(node.cond, out);
      collectExtraEffectChildren(node.then, out);
      collectExtraEffectChildren(node.else_, out);
      return;
    case "Record":
      for (const f of node.fields) collectExtraEffectChildren(f.value, out);
      return;
    case "Get":
      collectExtraEffectChildren(node.record, out);
      return;
    case "Match":
      collectExtraEffectChildren(node.scrutinee, out);
      for (const arm of node.arms) collectExtraEffectChildren(arm.body, out);
      return;
    case "Ascribe":
      collectExtraEffectChildren(node.expr, out);
      return;
    default:
      return;
  }
}

const registerTemplateHookNodes = (root: CoreExpr): Effect.Effect<void, never, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const extras: CoreExpr[] = [root];
    collectExtraEffectChildren(root, extras);
    yield* Ref.update(ctx.hookNodes, (existing) => [...existing, ...extras]);
  });

// ---------------------------------------------------------------------------
// Quasiquote template rewriting & object-level checking
// ---------------------------------------------------------------------------

interface UnquoteEntry {
  readonly synthName: string;
  readonly displayName: string;
  readonly innerType: Type;
}

function attachRelatedSignature(error: InferenceError, decl: TypedMacroDecl): InferenceError {
  const cleanedMessage = error.message.replace(/__unquote_\d+_([A-Za-z0-9_?!+\-*/<>=.:]+)/g, "~$1");
  const alreadyHasSig = (error.related ?? []).some(
    (r) =>
      r.span.startOffset === decl.signatureSpan.start &&
      r.span.endOffset === decl.signatureSpan.end,
  );
  const related = alreadyHasSig
    ? error.related
    : [
        ...(error.related ?? []),
        {
          message: "Expected type declared here",
          span: {
            sourceId: decl.signatureSpan.sourceId ?? "",
            startOffset: decl.signatureSpan.start,
            endOffset: decl.signatureSpan.end,
          },
        },
      ];
  return new InferenceError({
    ...error,
    message: cleanedMessage,
    origin: error.origin ?? { nodeId: `typed-macro:${decl.macroSpan.start}`, span: decl.macroSpan, kind: "typed-macro" },
    ...(related ? { related } : {}),
  });
}

/**
 * Walk a quasiquote template SExpr, resolving every `(unquote x)` against
 * `metaEnv` and replacing it with a fresh synthetic object-level symbol
 * carrying the unquote's exact source span.
 */
const rewriteQuasiquoteTemplate = (
  template: SExpr,
  objectEnv: TypeEnv,
  metaEnv: ReadonlyMap<string, Type>,
  decl: TypedMacroDecl,
): Effect.Effect<{ readonly rewritten: SExpr; readonly unquotes: readonly UnquoteEntry[] }, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const unquotes: UnquoteEntry[] = [];
    let counter = 0;

    const visit = (node: SExpr): Effect.Effect<SExpr, InferenceError, InferContext> =>
      Effect.gen(function* () {
        if (node._tag === "List" && node.items.length > 0 && node.items[0]?._tag === "Sym") {
          const headName = node.items[0].name;

          if (headName === "unquote") {
            if (node.items.length !== 2) {
              return yield* ctx.fail(
                { nodeId: `unquote:${node.loc.start}`, span: spanOf(node), kind: "unquote" },
                { code: "typecheck/arity", message: "unquote expects 1 argument" },
              );
            }
            const inner = node.items[1]!;

            // Case 1: unquoting a macro parameter `~x`
            if (inner._tag === "Sym") {
              const metaType = metaEnv.get(inner.name);
              if (metaType === undefined) {
                return yield* ctx.fail(
                  { nodeId: `unquote:${node.loc.start}`, span: spanOf(node), kind: "unquote" },
                  {
                    code: "typecheck/unbound-symbol",
                    message: `Unbound macro parameter '${inner.name}' in unquote`,
                  },
                );
              }
              const s = yield* Ref.get(ctx.subst);
              const resolvedMeta = applyType(s, metaType);
              const objectType = extractExprInner(resolvedMeta);
              if (!objectType) {
                return yield* ctx.fail(
                  { nodeId: `unquote:${node.loc.start}`, span: spanOf(node), kind: "unquote" },
                  {
                    code: "typecheck/type-mismatch",
                    expected: "Expr<T>",
                    got: showType(resolvedMeta),
                    message: `Cannot unquote '${inner.name}' of type ${showType(resolvedMeta)}; unquote expects an (Expr T) value`,
                  },
                );
              }
              const synthName = `__unquote_${counter++}_${inner.name}`;
              unquotes.push({ synthName, displayName: inner.name, innerType: objectType });
              return { _tag: "Sym", name: synthName, loc: node.loc } satisfies SExpr;
            }

            // Case 2: unquoting a nested quasiquote `` ~`e ``
            if (
              inner._tag === "List" &&
              inner.items.length === 2 &&
              inner.items[0]?._tag === "Sym" &&
              inner.items[0].name === "quasiquote"
            ) {
              const inferred = yield* inferQuasiquoteTemplate(inner.items[1]!, objectEnv, metaEnv, decl);
              const synthName = `__unquote_${counter++}_qq`;
              unquotes.push({ synthName, displayName: "quasiquote", innerType: inferred });
              return { _tag: "Sym", name: synthName, loc: node.loc } satisfies SExpr;
            }

            // Case 3: unquoting a non-Expr literal or expression
            return yield* ctx.fail(
              { nodeId: `unquote:${node.loc.start}`, span: spanOf(node), kind: "unquote" },
              {
                code: "typecheck/type-mismatch",
                expected: "Expr<T>",
                got: inner._tag,
                message: "Cannot unquote a non-Expr value inside a typed macro quasiquote",
              },
            );
          }

          if (headName === "unquote-splicing") {
            return yield* ctx.fail(
              { nodeId: `unquote-splicing:${node.loc.start}`, span: spanOf(node), kind: "unquote" },
              {
                code: "typecheck/type-mismatch",
                message: "unquote-splicing (~@) is not supported in statically typed (Expr T) quasiquote templates",
              },
            );
          }

          if (headName === "quote") {
            return node;
          }

          const items: SExpr[] = [];
          for (const item of node.items) {
            items.push(yield* visit(item));
          }
          return { ...node, items };
        }

        if (node._tag === "List") {
          const items: SExpr[] = [];
          for (const item of node.items) items.push(yield* visit(item));
          return { ...node, items };
        }

        if (node._tag === "Vector") {
          const items: SExpr[] = [];
          for (const item of node.items) items.push(yield* visit(item));
          return { ...node, items };
        }

        if (node._tag === "Map") {
          const pairs: (readonly [SExpr, SExpr])[] = [];
          for (const [k, v] of node.pairs) {
            pairs.push([yield* visit(k), yield* visit(v)] as const);
          }
          return { ...node, pairs };
        }

        return node;
      });

    const rewritten = yield* visit(template);
    return { rewritten, unquotes };
  });

/**
 * Infer the object-level type of a quasiquote template (used for meta-level
 * `let` bindings and nested `` ~`e ``).
 */
const inferQuasiquoteTemplate = (
  template: SExpr,
  objectEnv: TypeEnv,
  metaEnv: ReadonlyMap<string, Type>,
  decl: TypedMacroDecl,
): Effect.Effect<Type, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const { rewritten, unquotes } = yield* rewriteQuasiquoteTemplate(template, objectEnv, metaEnv, decl);
    const coreTemplate = yield* Effect.try({
      try: () => lower(rewritten),
      catch: (e) =>
        e instanceof InferenceError
          ? e
          : new InferenceError({
              message: e instanceof Error ? e.message : String(e),
              origin: { nodeId: `typed-macro:${template.loc.start}`, span: spanOf(template), kind: "typed-macro" },
              details: { code: "typecheck/lower" },
            }),
    });

    const checkEnv = new Map(applyEnv(yield* Ref.get(ctx.subst), objectEnv));
    for (const u of unquotes) {
      checkEnv.set(u.synthName, mono(u.innerType));
    }

    const inferred = (yield* withAmbientEffectScope(inferExpr(checkEnv, coreTemplate))).value;
    const resolved = applyType(yield* Ref.get(ctx.subst), inferred);
    yield* ctx.recordType(coreTemplate.id, resolved);
    yield* registerTemplateHookNodes(coreTemplate);
    return resolved;
  });

/**
 * Check a quasiquote template against `expectedObjectType` at the object level,
 * recording inferred types for every node inside the template.
 */
const checkQuasiquoteTemplate = (
  template: SExpr,
  objectEnv: TypeEnv,
  metaEnv: ReadonlyMap<string, Type>,
  expectedObjectType: Type,
  decl: TypedMacroDecl,
): Effect.Effect<void, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;
    const { rewritten, unquotes } = yield* rewriteQuasiquoteTemplate(template, objectEnv, metaEnv, decl);
    const coreTemplate = yield* Effect.try({
      try: () => lower(rewritten),
      catch: (e) =>
        e instanceof InferenceError
          ? e
          : new InferenceError({
              message: e instanceof Error ? e.message : String(e),
              origin: { nodeId: `typed-macro:${template.loc.start}`, span: spanOf(template), kind: "typed-macro" },
              details: { code: "typecheck/lower" },
            }),
    });

    const checkEnv = new Map(applyEnv(yield* Ref.get(ctx.subst), objectEnv));
    for (const u of unquotes) {
      checkEnv.set(u.synthName, mono(u.innerType));
    }

    const expectedResolved = applyType(yield* Ref.get(ctx.subst), expectedObjectType);
    const declaredEffect = extractOperationalEffect(expectedResolved, decl.signatureSpan);

    const checkAttempt = yield* Effect.result(
      withAmbientEffectScope(checkExpr(checkEnv, coreTemplate, expectedResolved)),
    );

    if (checkAttempt._tag === "Failure") {
      // Refine operational Effect set failures to report mechanics/undeclared-error
      // or mechanics/undeclared-requirement when applicable.
      if (declaredEffect) {
        const substSnapshot = yield* Ref.get(ctx.subst);
        const pendingSnapshot = yield* Ref.get(ctx.pendingConstraints);
        const probe = yield* Effect.result(withAmbientEffectScope(inferExpr(checkEnv, coreTemplate)));
        const probeSubst = yield* Ref.get(ctx.subst);
        yield* Ref.set(ctx.subst, substSnapshot);
        yield* Ref.set(ctx.pendingConstraints, pendingSnapshot);
        if (probe._tag === "Success") {
          const actualEffect = extractOperationalEffect(
            applyType(probeSubst, probe.success.value),
            coreTemplate.span,
          );
          if (actualEffect) {
            const diagnostics = checkOperationalEffectAgainst(
              actualEffect,
              declaredEffect,
              `macro ${decl.name}`,
              coreTemplate.span,
            );
            const first = diagnostics[0];
            if (first) {
              for (const extra of diagnostics.slice(1)) {
                const extraSpan = extra.span ?? coreTemplate.span;
                yield* Ref.update(ctx.diagnostics, (ds) => [
                  ...ds,
                  {
                    code: extra.code,
                    message: extra.message,
                    severity: "error" as const,
                    source: "hm",
                    span: extraSpan,
                  },
                ]);
              }
              return yield* Effect.fail(
                attachRelatedSignature(
                  new InferenceError({
                    message: first.message,
                    origin: {
                      nodeId: coreTemplate.id,
                      span: first.span ?? coreTemplate.span,
                      kind: "effect-signature",
                    },
                    details: { code: first.code, message: first.message },
                  }),
                  decl,
                ),
              );
            }
          }
        }
      }
      return yield* Effect.fail(attachRelatedSignature(checkAttempt.failure, decl));
    }

    const finalType = applyType(yield* Ref.get(ctx.subst), checkAttempt.success.value);
    yield* ctx.recordType(coreTemplate.id, finalType);
    yield* registerTemplateHookNodes(coreTemplate);
  });

// ---------------------------------------------------------------------------
// Meta-level macro body checking
// ---------------------------------------------------------------------------

const checkMacroBody = (
  body: SExpr,
  objectEnv: TypeEnv,
  metaEnv: ReadonlyMap<string, Type>,
  expectedMetaType: Type,
  decl: TypedMacroDecl,
): Effect.Effect<void, InferenceError, InferContext> =>
  Effect.gen(function* () {
    const ctx = yield* InferContext;

    // 1. Quasiquote: `(quasiquote template)`
    if (
      body._tag === "List" &&
      body.items.length === 2 &&
      body.items[0]?._tag === "Sym" &&
      body.items[0].name === "quasiquote"
    ) {
      const expectedObjectType = extractExprInner(applyType(yield* Ref.get(ctx.subst), expectedMetaType));
      if (!expectedObjectType) {
        return yield* ctx.fail(
          { nodeId: `typed-macro:${body.loc.start}`, span: spanOf(body), kind: "typed-macro" },
          {
            code: "typecheck/type-mismatch",
            expected: showType(expectedMetaType),
            got: "Expr<T>",
            message: `Quasiquote produces an (Expr T) value, but macro '${decl.name}' expects ${showType(expectedMetaType)}`,
          },
        );
      }
      yield* checkQuasiquoteTemplate(body.items[1]!, objectEnv, metaEnv, expectedObjectType, decl);
      return;
    }

    // 2. Meta-level variable reference (e.g. `(macro (id x) x)`)
    if (body._tag === "Sym") {
      const actual = metaEnv.get(body.name);
      if (actual === undefined) {
        return yield* ctx.fail(
          { nodeId: `typed-macro:${body.loc.start}`, span: spanOf(body), kind: "typed-macro" },
          {
            code: "typecheck/unbound-symbol",
            message: `Unbound macro parameter '${body.name}'`,
          },
        );
      }
      const varNode = CVar(spanOf(body), body.name);
      yield* assignType(actual, expectedMetaType, originOf(varNode, "typed-macro")).pipe(
        Effect.mapError((err) => attachRelatedSignature(err, decl)),
      );
      yield* ctx.recordType(varNode.id, applyType(yield* Ref.get(ctx.subst), actual));
      yield* Ref.update(ctx.hookNodes, (nodes) => [...nodes, varNode]);
      return;
    }

    // 3. Meta-level control flow: `if`, `let`, `do`, `cond`
    if (body._tag === "List" && body.items.length > 0 && body.items[0]?._tag === "Sym") {
      const headName = body.items[0].name;

      if (headName === "if" && body.items.length === 4) {
        yield* checkMacroBody(body.items[2]!, objectEnv, metaEnv, expectedMetaType, decl);
        yield* checkMacroBody(body.items[3]!, objectEnv, metaEnv, expectedMetaType, decl);
        return;
      }

      if (headName === "do" && body.items.length >= 2) {
        yield* checkMacroBody(body.items[body.items.length - 1]!, objectEnv, metaEnv, expectedMetaType, decl);
        return;
      }

      if (headName === "cond" && body.items.length >= 3) {
        for (let i = 2; i < body.items.length; i += 2) {
          yield* checkMacroBody(body.items[i]!, objectEnv, metaEnv, expectedMetaType, decl);
        }
        return;
      }

      if (headName === "let" && body.items.length >= 3 && body.items[1]?._tag === "Vector") {
        const nextMetaEnv = new Map(metaEnv);
        const bindings = body.items[1].items;
        for (let i = 0; i + 1 < bindings.length; i += 2) {
          const bindSym = bindings[i]!;
          const bindVal = bindings[i + 1]!;
          if (bindSym._tag !== "Sym") continue;
          if (
            bindVal._tag === "List" &&
            bindVal.items.length === 2 &&
            bindVal.items[0]?._tag === "Sym" &&
            bindVal.items[0].name === "quasiquote"
          ) {
            const innerT = yield* inferQuasiquoteTemplate(bindVal.items[1]!, objectEnv, nextMetaEnv, decl);
            nextMetaEnv.set(bindSym.name, {
              _tag: "TApp",
              con: TCon("Expr"),
              args: [innerT],
            });
          } else if (bindVal._tag === "Sym" && nextMetaEnv.has(bindVal.name)) {
            nextMetaEnv.set(bindSym.name, nextMetaEnv.get(bindVal.name)!);
          }
        }
        const letBody: SExpr =
          body.items.length === 3
            ? body.items[2]!
            : { _tag: "List", items: [{ _tag: "Sym", name: "do", loc: body.loc }, ...body.items.slice(2)], loc: body.loc };
        yield* checkMacroBody(letBody, objectEnv, nextMetaEnv, expectedMetaType, decl);
        return;
      }
    }

    // 4. Plain literal returned directly when (Expr U) is expected -> type mismatch
    if (body._tag === "Num" || body._tag === "Str" || body._tag === "Bool") {
      const gotName = body._tag === "Num" ? "Int" : body._tag === "Str" ? "String" : "Bool";
      return yield* Effect.fail(
        attachRelatedSignature(
          new InferenceError({
            message: `Type mismatch: expected ${showType(expectedMetaType)}, got ${gotName}`,
            origin: { nodeId: `typed-macro:${body.loc.start}`, span: spanOf(body), kind: "typed-macro" },
            details: { code: "typecheck/type-mismatch", expected: showType(expectedMetaType), got: gotName },
          }),
          decl,
        ),
      );
    }
  });

// ---------------------------------------------------------------------------
// Entry point: check one typed macro declaration
// ---------------------------------------------------------------------------

/**
 * Typecheck a single typed macro declaration at definition time against its
 * declared `Expr`-based signature.
 */
export const checkTypedMacroDecl = (
  decl: TypedMacroDecl,
  objectEnv: TypeEnv,
  knownServices: ReadonlySet<string>,
): Effect.Effect<void, InferenceError, InferContext> =>
  Effect.gen(function* () {
    if (decl.signatureError) {
      return yield* Effect.fail(decl.signatureError);
    }
    if (!decl.signature) return;

    const ctx = yield* InferContext;

    // Validate any Effect error/requirement sets in the macro signature.
    const knownErrors = yield* Ref.get(ctx.errorTypes);
    const sigDiagnostics = validateEffectSignature(decl.signature, {
      knownErrors,
      knownServices,
      allowSetVariables: true,
    });
    const firstDiag = sigDiagnostics[0];
    if (firstDiag) {
      for (const extra of sigDiagnostics.slice(1)) {
        const extraSpan = extra.span ?? decl.signatureSpan;
        yield* Ref.update(ctx.diagnostics, (ds) => [
          ...ds,
          { code: extra.code, message: extra.message, severity: "error" as const, source: "hm", span: extraSpan },
        ]);
      }
      const span = firstDiag.span ?? decl.signatureSpan;
      return yield* ctx.fail(
        { nodeId: `effect-sig:${span.start}`, span, kind: "effect-signature" },
        { code: firstDiag.code, message: firstDiag.message },
      );
    }

    // Skolemize polymorphic type variables in the signature so they cannot unify
    // with concrete types inside the macro template.
    const sigVars = new Set<string>();
    collectSignatureTypeVars(decl.signature, sigVars);
    const tvarMap = new Map<string, Type>();
    for (const v of sigVars) tvarMap.set(v, TCon(v));
    const rvarMap = new Map<string, Row>();

    // Decompose signature into parameter types and return type.
    const paramTypes: Type[] = [];
    let retType: Type;
    if (decl.signature._tag === "TEFun") {
      for (const p of decl.signature.params) {
        paramTypes.push(yield* typeExprToType(p, tvarMap, rvarMap));
      }
      retType = yield* typeExprToType(decl.signature.ret, tvarMap, rvarMap);
    } else {
      retType = yield* typeExprToType(decl.signature, tvarMap, rvarMap);
    }

    // Check arity between macro parameters and signature parameters.
    if (!decl.restParam && paramTypes.length !== decl.params.length) {
      return yield* Effect.fail(
        attachRelatedSignature(
          new InferenceError({
            message: `Macro '${decl.name}' declares ${decl.params.length} parameter(s), but its signature has ${paramTypes.length}`,
            origin: { nodeId: `typed-macro:${decl.macroSpan.start}`, span: decl.macroSpan, kind: "typed-macro" },
            details: { code: "typecheck/arity", expected: paramTypes.length, got: decl.params.length },
          }),
          decl,
        ),
      );
    }

    // Verify return type is `(Expr U)`.
    if (!extractExprInner(retType)) {
      return yield* ctx.fail(
        { nodeId: `typed-macro:${decl.signatureSpan.start}`, span: decl.signatureSpan, kind: "typed-macro" },
        {
          code: "typecheck/type-mismatch",
          expected: "Expr<T>",
          got: showType(retType),
          message: `Typed macro '${decl.name}' must return an (Expr T) type, got ${showType(retType)}`,
        },
      );
    }

    // Build meta-level parameter environment.
    const metaEnv = new Map<string, Type>();
    for (let i = 0; i < decl.params.length; i++) {
      const param = decl.params[i]!;
      const pType = paramTypes[i];
      if (pType !== undefined) {
        metaEnv.set(param.name, pType);
      }
    }

    yield* checkMacroBody(decl.body, objectEnv, metaEnv, retType, decl);
  });
