/**
 * Unified HM entry point for checking Effect programs and producing the
 * checked binding/type/effect-set summary consumed by IR projection & codegen
 * (Wave U3 cutover / U6).
 */
import { Effect, Layer, Ref } from "effect";
import { parse } from "../reader/parser.js";
import { toSExprMany } from "../reader/to-sexpr.js";
import type { SExpr } from "../reader/types.js";
import { expandEffectDeclarations, expandEffectLibrary } from "../mechanics/effect-library.js";
import { desugarDirectEffectsForHm } from "../surface/effect.js";
import { domainLowering } from "../surface/lowering.js";
import type { Row, Type } from "./types.js";
import { REmpty, RExtend, showType, TCon, TRow, tBool, tFloat, tInt, tNil, tStr } from "./types.js";
import type { TypeEnv } from "./substitution.js";
import { applyType } from "./substitution.js";
import type { CoreExpr, Span } from "./core-expr.js";
import { exprChildren, resetNodeIds } from "./core-expr.js";
import { InferenceError } from "./errors.js";
import {
  InferContext,
  makeOwnedInferContext,
  type InferDiagnostic,
  type NodeTypeMap,
} from "./context.js";
import { inferProgram } from "./infer.js";
import { authorSpanOf } from "./lower-core.js";
import { lowerProgram } from "./lower.js";
import { unifiedFormProvider } from "./unified-form-provider.js";
import type { DSLTypeProvider } from "./dsl-provider.js";
import type { BuiltinSchemeProvider } from "./builtin-schemes.js";
import {
  extractOperationalEffect,
  type EffectProvenance,
  type OperationalEffect,
} from "./effect-sets.js";
import { effectBuiltinScheme, extractLayer } from "./infer-effect.js";

export interface CheckedLayerSummary {
  readonly provides: EffectProvenance;
  readonly errors: EffectProvenance;
  readonly requirements: EffectProvenance;
}

export interface CheckedEffectBinding {
  readonly name: string;
  readonly type: Type;
  readonly display: string;
  readonly effect?: OperationalEffect | undefined;
  readonly layer?: CheckedLayerSummary | undefined;
  readonly span?: Span | undefined;
}

export interface CheckEffectProgramOptions {
  readonly sourceId?: string | undefined;
  readonly dslProvider?: DSLTypeProvider | undefined;
  readonly builtinScheme?: BuiltinSchemeProvider | undefined;
  readonly initialEnv?: TypeEnv | undefined;
}

export interface CheckedEffectProgram {
  readonly ok: boolean;
  readonly phase?: "read" | "surface" | "lower" | "infer" | undefined;
  readonly core?: readonly CoreExpr[] | undefined;
  readonly bindings: ReadonlyMap<string, CheckedEffectBinding>;
  readonly services: ReadonlyMap<string, ReadonlyMap<string, Type>>;
  readonly errors: ReadonlySet<string>;
  readonly nodeTypes: NodeTypeMap;
  readonly spanTypes: ReadonlyMap<string, Type>;
  readonly diagnostics: readonly InferDiagnostic[];
}

function failResult(
  phase: "read" | "surface" | "lower" | "infer",
  diagnostics: readonly InferDiagnostic[],
): CheckedEffectProgram {
  return {
    ok: false,
    phase,
    bindings: new Map(),
    services: new Map(),
    errors: new Set(),
    nodeTypes: new Map(),
    spanTypes: new Map(),
    diagnostics,
  };
}

function resolveExprType(expr: CoreExpr, nodeTypes: ReadonlyMap<string, Type>): Type | undefined {
  const recorded = nodeTypes.get(expr.id);
  if (recorded !== undefined) return recorded;
  if (expr._tag === "Lit") {
    switch (expr.lit._tag) {
      case "LInt":
        return tInt;
      case "LFloat":
        return tFloat;
      case "LString":
        return tStr;
      case "LBool":
        return tBool;
      case "LNil":
        return tNil;
      case "LKeyword":
        return TCon(expr.lit.value);
      case "LSymbol":
        return TCon("Symbol");
      case "LQuoted":
        return TCon("Syntax");
    }
  }
  if (expr._tag === "Record") {
    let row: Row = REmpty;
    for (let i = expr.fields.length - 1; i >= 0; i--) {
      const field = expr.fields[i]!;
      const fieldType = resolveExprType(field.value, nodeTypes);
      if (fieldType === undefined) return undefined;
      row = RExtend(field.label, fieldType, row);
    }
    return TRow(row);
  }
  return undefined;
}

function collectSpanTypes(
  coreExprs: readonly CoreExpr[],
  nodeTypes: ReadonlyMap<string, Type>,
  bindings: ReadonlyMap<string, CheckedEffectBinding>,
  defaultSourceId: string | undefined,
): ReadonlyMap<string, Type> {
  const spanTypes = new Map<string, Type>();
  const fallbackOwner = new Map<string, string | undefined>();
  const ambiguousFallbacks = new Set<string>();

  const recordSpan = (span: Span, type: Type): void => {
    const bareKey = `${span.start}:${span.end}`;
    const sourceId = span.sourceId ?? defaultSourceId;
    if (sourceId !== undefined) {
      const fullKey = `${sourceId}:${bareKey}`;
      if (!spanTypes.has(fullKey)) {
        spanTypes.set(fullKey, type);
      }
      if (!ambiguousFallbacks.has(bareKey)) {
        if (!fallbackOwner.has(bareKey)) {
          fallbackOwner.set(bareKey, sourceId);
          spanTypes.set(bareKey, type);
        } else if (fallbackOwner.get(bareKey) !== sourceId) {
          ambiguousFallbacks.add(bareKey);
          spanTypes.delete(bareKey);
        }
      }
    } else if (!ambiguousFallbacks.has(bareKey) && !spanTypes.has(bareKey)) {
      fallbackOwner.set(bareKey, undefined);
      spanTypes.set(bareKey, type);
    }
    const author = authorSpanOf(span);
    if (author) recordSpan(author, type);
  };

  const visit = (expr: CoreExpr): void => {
    const resolved = resolveExprType(expr, nodeTypes);
    if (resolved !== undefined) recordSpan(expr.span, resolved);
    if (expr._tag === "DefLayer" && expr.body.kind === "provide") {
      for (const method of expr.body.methods) {
        const helperType = nodeTypes.get(`${expr.id}:helper:${method.name}`);
        if (helperType !== undefined) recordSpan(method.span, helperType);
      }
    }
    for (const child of exprChildren(expr)) {
      visit(child);
    }
  };

  for (const expr of coreExprs) {
    visit(expr);
  }
  for (const binding of bindings.values()) {
    if (binding.span) {
      recordSpan(binding.span, binding.type);
    }
  }
  return spanTypes;
}

function extractErrorSpan(error: unknown): Span | undefined {
  if (typeof error === "object" && error !== null) {
    if ("origin" in error && typeof error.origin === "object" && error.origin !== null && "span" in error.origin) {
      const span = error.origin.span as { readonly start?: unknown; readonly end?: unknown; readonly sourceId?: unknown } | undefined;
      if (typeof span?.start === "number" && typeof span?.end === "number") {
        return {
          start: span.start,
          end: span.end,
          ...(typeof span.sourceId === "string" ? { sourceId: span.sourceId } : {}),
        };
      }
    }
    if ("loc" in error && typeof error.loc === "object" && error.loc !== null) {
      const loc = error.loc as { readonly start?: unknown; readonly end?: unknown; readonly sourceId?: unknown };
      if (typeof loc.start === "number" && typeof loc.end === "number") {
        return {
          start: loc.start,
          end: loc.end,
          ...(typeof loc.sourceId === "string" ? { sourceId: loc.sourceId } : {}),
        };
      }
    }
  }
  return undefined;
}

function extractErrorCode(error: unknown, fallback: string): string {
  if (typeof error === "object" && error !== null && "details" in error && typeof error.details === "object" && error.details !== null) {
    const code = (error.details as Record<string, unknown>)["code"];
    if (typeof code === "string") return code;
  }
  return fallback;
}

function extractFunctionEffect(type: Type): OperationalEffect | undefined {
  let cursor = type;
  while (cursor._tag === "TFun") cursor = cursor.res;
  return extractOperationalEffect(cursor);
}

/**
 * Check already-parsed (and optionally domain-lowered) Effect forms with the HM
 * checker, returning a structured summary of bindings, services, error types,
 * operational Effect sets, Layer sets, and diagnostics.
 */
export function checkEffectForms(
  authored: readonly SExpr[],
  source: string | undefined,
  options: CheckEffectProgramOptions = {},
): CheckedEffectProgram {
  let exprs: readonly SExpr[];
  try {
    exprs = desugarDirectEffectsForHm(expandEffectDeclarations(domainLowering.effects(authored)));
  } catch (error) {
    const span = extractErrorSpan(error);
    return failResult("surface", [
      {
        code: extractErrorCode(error, "surface/invalid-form"),
        message: error instanceof Error ? error.message : String(error),
        severity: "error",
        source: "hm",
        ...(span ? { span } : {}),
      },
    ]);
  }

  let dslProvider: DSLTypeProvider | undefined;
  let coreExprs: ReturnType<typeof lowerProgram>;
  try {
    dslProvider = unifiedFormProvider(source ?? "", exprs, options.dslProvider);
    resetNodeIds();
    coreExprs = lowerProgram(exprs, dslProvider, { effectMode: true });
  } catch (error) {
    const span = extractErrorSpan(error);
    return failResult("lower", [
      {
        code: extractErrorCode(error, "typecheck/lower"),
        message: error instanceof Error ? error.message : String(error),
        severity: "error",
        source: "hm",
        ...(span ? { span } : {}),
      },
    ]);
  }

  return Effect.runSync(
    Effect.gen(function* () {
      const ctxService = yield* makeOwnedInferContext({
        effectMode: true,
        ...(source !== undefined ? { sourceText: source } : {}),
        ...(options.sourceId ? { sourceId: options.sourceId } : {}),
        builtinScheme: effectBuiltinScheme(options.builtinScheme),
      });
      const layer = Layer.succeed(InferContext, ctxService);
      let capturedEnv: TypeEnv = new Map();
      const formErrors: InferenceError[] = [];
      const outcome = yield* Effect.result(
        Effect.provide(
          inferProgram(
            coreExprs,
            options.initialEnv,
            dslProvider,
            exprs,
            (env) => {
              capturedEnv = env;
            },
            {
              onFormError: (error) => Effect.sync(() => void formErrors.push(error)),
            },
          ),
          layer,
        ),
      );
      const finalSubst = yield* Ref.get(ctxService.subst);
      const diagnostics = [...(yield* Ref.get(ctxService.diagnostics))];
      const rawNodeTypes = yield* Ref.get(ctxService.nodeTypes);
      const nodeTypes: Map<string, Type> = new Map();
      for (const [id, type] of rawNodeTypes) {
        nodeTypes.set(id, applyType(finalSubst, type));
      }
      const services = new Map(
        [...(yield* Ref.get(ctxService.serviceRegistry))].map(([name, methods]) => [
          name,
          new Map(methods),
        ]),
      );
      const errors = new Set(yield* Ref.get(ctxService.errorTypes));

      const failureToDiag = (failure: InferenceError): InferDiagnostic => {
        const span = extractErrorSpan(failure);
        const fallbackCode =
          typeof failure.details["expected"] === "string" && typeof failure.details["got"] === "string"
            ? "typecheck/type-mismatch"
            : "typecheck/error";
        return {
          code: extractErrorCode(failure, fallbackCode),
          message: failure.message,
          severity: "error",
          source: "hm",
          ...(failure.details && Object.keys(failure.details).length > 0 ? { details: failure.details } : {}),
          ...(span ? { span } : {}),
          ...(failure.help ? { help: failure.help } : {}),
          ...(failure.fix ? { fix: failure.fix } : {}),
          ...(failure.repairs ? { repairs: failure.repairs } : {}),
          ...(failure.related ? { related: failure.related } : {}),
        };
      };

      const failures = outcome._tag === "Failure" ? [...formErrors, outcome.failure] : formErrors;
      if (failures.length > 0) {
        diagnostics.unshift(...failures.map(failureToDiag));
      }

      const bindings = new Map<string, CheckedEffectBinding>();
      for (const [name, scheme] of capturedEnv) {
        const resolved = applyType(finalSubst, scheme.type);
        const eff = extractFunctionEffect(resolved);
        const layerSummary = extractLayer(resolved);
        bindings.set(name, {
          name,
          type: resolved,
          display: showType(resolved),
          ...(eff ? { effect: eff } : {}),
          ...(layerSummary ? { layer: layerSummary } : {}),
          ...(scheme.declaration ? { span: scheme.declaration } : {}),
        });
      }

      const spanTypes = collectSpanTypes(coreExprs, nodeTypes, bindings, options.sourceId);

      const hasErrors = diagnostics.some((d) => d.severity === "error");
      return {
        ok: !hasErrors,
        ...(hasErrors ? { phase: "infer" as const } : {}),
        core: coreExprs,
        bindings,
        services,
        errors,
        nodeTypes,
        spanTypes,
        diagnostics,
      };
    }),
  );
}

/**
 * Parse, expand `forma:effect`, lower, and HM-check an Effect program source.
 */
export function checkEffectProgram(
  source: string,
  options: CheckEffectProgramOptions = {},
): CheckedEffectProgram {
  const sourceId = options.sourceId ?? "program.lisp";
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(source);
  } catch (error) {
    const span = extractErrorSpan(error);
    return failResult("read", [
      {
        code: "read/syntax",
        message: error instanceof Error ? error.message : String(error),
        severity: "error",
        source: "hm",
        ...(span ? { span } : {}),
      },
    ]);
  }
  if (parsed.errors.length > 0) {
    return failResult(
      "read",
      parsed.errors.map((e) => ({
        code: "read/syntax",
        message: e.message,
        severity: "error" as const,
        source: "hm",
        ...(e.loc ? { span: { start: e.loc.start, end: e.loc.end } } : {}),
      })),
    );
  }

  const library = expandEffectLibrary(toSExprMany(parsed.redTree, sourceId), sourceId);
  if (!library.ok) {
    return failResult(
      "surface",
      library.diagnostics.map((d) => ({
        code: d.code,
        message: d.message,
        severity: "error" as const,
        source: "hm",
        ...(d.span ? { span: { start: d.span.startOffset, end: d.span.endOffset } } : {}),
      })),
    );
  }

  return checkEffectForms(library.exprs, source, options);
}
