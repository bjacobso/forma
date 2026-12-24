import { normalizeCoreProgram, retiredSpellingError } from "../surface/core.js";
import { coerceNumericBranches } from "../surface/coerce.js";
import { Effect } from "effect";
import type { SExpr, Loc } from "../reader/index.js";
import { parseManyToSExpr, signatureAsColon } from "../reader/index.js";
import { Env } from "../Env.js";
import { ArityError, KernelTypeError, StepLimitExceeded, withKernelSourceTrace } from "../diagnostic/errors.js";
import { authorNames } from "../diagnostic/diagnostic.js";
import { evaluateCompileTimeExprs } from "../evaluator/eval.js";
import { PRELUDE_SOURCE } from "./prelude.js";
import { defaultBuiltins } from "../builtins/index.js";
import { preludeSnapshotCache } from "../preludes/snapshot-cache.js";
import { kValueToSExpr } from "../evaluator/quasiquote.js";
import {
  copySourceTrace,
  markExpansion,
  sourceLocOf,
  sourceOriginsOf,
  tagExpandedExpr,
} from "../evaluator/source-trace.js";
import type { BuiltinFn, KMacro, KValue } from "../evaluator/types.js";
import { isKMacro, isKSExpr } from "../evaluator/types.js";
import { declinesCall } from "../evaluator/macros.js";
import { GensymScope, type GensymCounter } from "../builtins/macro.js";

const DEFAULT_MACRO_STEP_LIMIT = 10_000;

/** Optional expansion step and wall-clock limits scoped around synchronous expansion. */
export interface ExpansionBudget {
  readonly maxExpansionSteps?: number | undefined;
  readonly deadlineMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

let activeExpansionBudget: ExpansionBudget | undefined;

/** Run `fn` with a scoped expansion budget honored by `expandProgramSync`. */
export function withExpansionBudget<T>(budget: ExpansionBudget, fn: () => T): T {
  const previous = activeExpansionBudget;
  activeExpansionBudget = budget;
  try {
    return fn();
  } finally {
    activeExpansionBudget = previous;
  }
}

const preludeEnvCache = new WeakMap<Record<string, BuiltinFn>, Env>();

interface ExpandState {
  bindingCounter: number;
  readonly gensym: GensymCounter;
  expansionSteps: number;
  /** Per-call macro step limit, or the cumulative budget when `cumulative` is set. */
  readonly maxExpansionSteps: number;
  /** An explicit `maxExpansionSteps` budget bounds the whole expansion, not each macro call. */
  readonly cumulative: boolean;
  readonly deadlineMs?: number | undefined;
  readonly timeoutMs?: number | undefined;
}

function expansionLimitError(limit: number, steps: number, loc?: Loc): KernelTypeError {
  return new KernelTypeError({
    message: `Macro expansion exceeded the step limit of ${limit}`,
    expected: `at most ${limit} expansion steps`,
    got: `${steps} steps`,
    details: { code: "limit/expansion", limit },
    ...(loc ? { loc } : {}),
  });
}

function expansionTimeLimitError(timeoutMs: number | undefined, loc?: Loc): KernelTypeError {
  return new KernelTypeError({
    message: timeoutMs !== undefined
      ? `Macro expansion exceeded the time limit of ${timeoutMs}ms`
      : "Macro expansion exceeded its time limit",
    expected: timeoutMs !== undefined ? `completion within ${timeoutMs}ms` : "completion within time limit",
    got: "timeout",
    details: { code: "limit/time", ...(timeoutMs !== undefined ? { limit: timeoutMs } : {}) },
    ...(loc ? { loc } : {}),
  });
}

function checkExpansionBudget(state: ExpandState, loc?: Loc): number {
  if (state.deadlineMs !== undefined && Date.now() >= state.deadlineMs) {
    throw expansionTimeLimitError(state.timeoutMs, loc);
  }
  if (!state.cumulative) return state.maxExpansionSteps;
  const remaining = state.maxExpansionSteps - state.expansionSteps;
  if (remaining <= 0) {
    throw expansionLimitError(state.maxExpansionSteps, state.expansionSteps, loc);
  }
  return remaining;
}

/** Account for a finished compile-time evaluation against a cumulative budget. */
function recordExpansionSteps(state: ExpandState, steps: number, loc?: Loc): void {
  if (!state.cumulative) return;
  state.expansionSteps += Math.max(1, steps);
  if (state.expansionSteps > state.maxExpansionSteps) {
    throw expansionLimitError(state.maxExpansionSteps, state.expansionSteps, loc);
  }
}

function isStepLimitError(error: unknown): error is StepLimitExceeded {
  if (error instanceof StepLimitExceeded) return true;
  if (error && typeof error === "object") {
    const candidate = error as { _tag?: string; cause?: { _tag?: string; error?: unknown } };
    if (candidate._tag === "StepLimitExceeded") return true;
    if (candidate.cause?._tag === "Fail") return isStepLimitError(candidate.cause.error);
  }
  return false;
}

export interface ExpandProgramOptions {
  readonly builtins: Record<string, BuiltinFn>;
  readonly env?: Env;
  readonly includePrelude?: boolean;
  /**
   * Evaluate inline compile-time calls after macro expansion.
   *
   * This is intended for consumers like domain DSL compilers that embed
   * kernel expressions inside non-kernel forms and need those subexpressions
   * normalized through the same frontend as the rest of the language.
   *
   * Evaluation failures are treated as "not inlineable" so downstream
   * consumers can continue reporting their own form-level diagnostics.
   */
  readonly inlineCompileTimeCalls?: boolean;
  /**
   * Keep top-level `__macro` forms in the returned program.
   *
   * Runtime entry points leave this off so the expanded program contains only
   * runtime forms. Compile-time tooling can opt in when it needs the original
   * macro definitions to stay in the output stream.
   */
  readonly keepMacroDefs?: boolean;
  readonly macroStepLimit?: number;
  readonly deadlineMs?: number;
  readonly timeoutMs?: number;
  /**
   * The `gensym` counter to continue. Defaults to a fresh counter, so the
   * same program expands to the same names however many expansions ran before.
   */
  readonly gensym?: GensymCounter;
  /**
   * Type declarations visible to the program but defined elsewhere, such as
   * imported record types. They inform implicit `Some`/`None` filling only.
   */
  readonly contextTypes?: readonly SExpr[];
}

export interface ExpandProgramResult {
  readonly exprs: readonly SExpr[];
  readonly env: Env;
}

/**
 * Shared expansion frontend for the Lisp kernel.
 *
 * This pass:
 * - injects the prelude macro environment unless disabled
 * - evaluates top-level `__macro` forms in the compile-time evaluator
 * - expands user and prelude macros recursively
 * - normalizes destructuring in `fn` / `let`
 *
 * It does not lower every surface form to the VM subset. Forms such as
 * `match`, `__sum-type`, and type ascriptions may still remain for non-VM
 * consumers after expansion.
 */
export function expandProgramSync(
  exprs: readonly SExpr[],
  options: ExpandProgramOptions,
): ExpandProgramResult {
  const explicitSteps = options.macroStepLimit ?? activeExpansionBudget?.maxExpansionSteps;
  const macroStepLimit = explicitSteps ?? DEFAULT_MACRO_STEP_LIMIT;
  const deadlineMs = options.deadlineMs ?? activeExpansionBudget?.deadlineMs;
  const timeoutMs = options.timeoutMs ?? activeExpansionBudget?.timeoutMs;
  const state: ExpandState = {
    bindingCounter: 0,
    gensym: options.gensym ?? { next: 0 },
    expansionSteps: 0,
    maxExpansionSteps: macroStepLimit,
    cumulative: activeExpansionBudget?.maxExpansionSteps !== undefined && options.macroStepLimit === undefined,
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  let macroEnv = makeMacroEnv(options);
  const inlineCompileTimeCalls = options.inlineCompileTimeCalls === true;
  const expanded: SExpr[] = [];

  for (const expr of normalizeCoreProgram(exprs, true, options.contextTypes)) {
    if (isTopLevelDefMacro(expr)) {
      macroEnv = evalTopLevel(expr, macroEnv, options.builtins, state);
      if (options.keepMacroDefs === true) {
        expanded.push(expr);
      }
      continue;
    }

    expanded.push(
      expandExpr(expr, macroEnv, options.builtins, macroStepLimit, state, inlineCompileTimeCalls),
    );
  }

  return { exprs: coerceNumericBranches(expanded, options.contextTypes), env: macroEnv };
}

function makeMacroEnv(options: ExpandProgramOptions): Env {
  const baseEnv =
    options.includePrelude === false ? undefined : getPreludeEnvSync(options.builtins);
  if (!options.env) {
    return baseEnv ?? Env.empty();
  }
  return baseEnv ? options.env.withParent(baseEnv) : options.env;
}

export function getPreludeEnvSync(builtins: Record<string, BuiltinFn>): Env {
  const cached = preludeEnvCache.get(builtins);
  if (cached) {
    return cached;
  }

  const cacheKey = preludeSnapshotCache && builtins === defaultBuiltins ? JSON.stringify(["kernel",PRELUDE_SOURCE]) : undefined;
  const snapshot = cacheKey ? preludeSnapshotCache?.get<Env>(cacheKey) : undefined;
  const env = snapshot ?? Effect.runSync(
    Effect.gen(function* () {
      const exprs = normalizeCoreProgram(yield* parseManyToSExpr(PRELUDE_SOURCE));
      const result = yield* evaluateCompileTimeExprs(exprs, {
        stepLimit: DEFAULT_MACRO_STEP_LIMIT,
        builtins,
      });
      return result.env;
    }).pipe(Effect.provideService(GensymScope, { next: 0 })),
  );

  if (cacheKey && !snapshot) preludeSnapshotCache?.set(cacheKey,env);
  preludeEnvCache.set(builtins, env);
  return env;
}

function evalTopLevel(
  expr: SExpr,
  env: Env,
  builtins: Record<string, BuiltinFn>,
  state: ExpandState,
): Env {
  const loc = sourceLocOf(expr);
  const remaining = checkExpansionBudget(state, loc);
  try {
    const result = Effect.runSync(
      evaluateCompileTimeExprs([expr], {
        stepLimit: remaining,
        builtins,
        env,
      }).pipe(Effect.provideService(GensymScope, state.gensym)),
    );
    recordExpansionSteps(state, result.steps, loc);
    return result.env;
  } catch (error) {
    if (state.cumulative && isStepLimitError(error)) {
      throw expansionLimitError(state.maxExpansionSteps, state.maxExpansionSteps + 1, loc);
    }
    throw error;
  }
}

function freshBinding(prefix: string, loc: Loc, state: ExpandState): SExpr {
  return { _tag: "Sym", name: `@${prefix}_${state.bindingCounter++}`, loc };
}

function sym(name: string, loc: Loc): SExpr {
  return { _tag: "Sym", name, loc };
}

function list(items: readonly SExpr[], loc: Loc): SExpr {
  return { _tag: "List", items, loc };
}

function vector(items: readonly SExpr[], loc: Loc): SExpr {
  return { _tag: "Vector", items, loc };
}

function expandExpr(
  expr: SExpr,
  macroEnv: Env,
  builtins: Record<string, BuiltinFn>,
  macroStepLimit: number,
  state: ExpandState,
  inlineCompileTimeCalls: boolean,
): SExpr {
  if (expr._tag === "List" && expr.items.length > 0) {
    let head = expr.items[0]!;
    if (head._tag === "Sym") {
      const binding = macroEnv.lookup(head.name);
      if (binding !== undefined && isKMacro(binding)) {
        const expanded = expandMacroCall(expr, binding, builtins, macroStepLimit, state);
        if (expanded !== undefined) {
          return expandExpr(
            expanded,
            macroEnv,
            builtins,
            macroStepLimit,
            state,
            inlineCompileTimeCalls,
          );
        }
        // Declined: the head keeps its core meaning under its author spelling.
        head = copySourceTrace(head, { ...head, name: authorNames(head.name) });
        expr = copySourceTrace(expr, { ...expr, items: [head, ...expr.items.slice(1)] });
      }

      const retired = retiredSpellingError(expr);
      if (retired !== undefined) throw retired;

      // A macro can build `(signature name Type)` from parts the reader never saw together.
      const declared = signatureAsColon(expr.items);
      if (declared !== expr.items) {
        head = copySourceTrace(head, declared[0] as typeof head);
        expr = copySourceTrace(expr, { ...expr, items: [head, ...expr.items.slice(1)] });
      }

      switch (head.name) {
        case "quote":
        case "quasiquote":
        case "__macro":
        case "::":
        case "__sum-type":
        case "__typeclass":
          return expr;
        case ":":
          return expandAscribe(
            expr,
            macroEnv,
            builtins,
            macroStepLimit,
            state,
            inlineCompileTimeCalls,
          );
        case "instance":
          return expandInstance(
            expr,
            macroEnv,
            builtins,
            macroStepLimit,
            state,
            inlineCompileTimeCalls,
          );
        case "match":
          return expandMatch(
            expr,
            macroEnv,
            builtins,
            macroStepLimit,
            state,
            inlineCompileTimeCalls,
          );
        case "fn":
          return expandFn(expr, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls);
        case "let":
          return expandLet(expr, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls);
      }

      if (inlineCompileTimeCalls) {
        const inlined = tryInlineCompileTimeCall(
          expr,
          macroEnv,
          builtins,
          macroStepLimit,
          state.gensym,
        );
        if (inlined) {
          return expandExpr(
            inlined,
            macroEnv,
            builtins,
            macroStepLimit,
            state,
            inlineCompileTimeCalls,
          );
        }
      }
    }
  }

  switch (expr._tag) {
    case "Num":
    case "Str":
    case "Bool":
    case "Sym":
    case "Set":
    case "Error":
      return expr;
    case "Vector":
      return copySourceTrace(
        expr,
        vector(
          expr.items.map((item) =>
            expandExpr(item, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
          ),
          expr.loc,
        ),
      );
    case "Map":
      return copySourceTrace(expr, {
        _tag: "Map",
        pairs: expr.pairs.map(([k, v]) => [
          expandExpr(k, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
          expandExpr(v, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
        ]),
        loc: expr.loc,
      });
    case "List":
      return copySourceTrace(
        expr,
        list(
          expr.items.map((item) =>
            expandExpr(item, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
          ),
          expr.loc,
        ),
      );
  }
}

function expandAscribe(
  expr: SExpr & { _tag: "List" },
  macroEnv: Env,
  builtins: Record<string, BuiltinFn>,
  macroStepLimit: number,
  state: ExpandState,
  inlineCompileTimeCalls: boolean,
): SExpr {
  if (expr.items.length !== 3) {
    return expr;
  }

  return copySourceTrace(
    expr,
    list(
      [
        expr.items[0]!,
        expandExpr(
          expr.items[1]!,
          macroEnv,
          builtins,
          macroStepLimit,
          state,
          inlineCompileTimeCalls,
        ),
        expr.items[2]!,
      ],
      expr.loc,
    ),
  );
}

function expandInstance(
  expr: SExpr & { _tag: "List" },
  macroEnv: Env,
  builtins: Record<string, BuiltinFn>,
  macroStepLimit: number,
  state: ExpandState,
  inlineCompileTimeCalls: boolean,
): SExpr {
  const items: SExpr[] = [];

  for (let i = 0; i < expr.items.length; i++) {
    const item = expr.items[i]!;
    if (
      item._tag === "List" &&
      item.items.length === 3 &&
      item.items[0]?._tag === "Sym" &&
      item.items[0].name === "define"
    ) {
      items.push(
        copySourceTrace(
          item,
          list(
            [
              item.items[0]!,
              item.items[1]!,
              expandExpr(
                item.items[2]!,
                macroEnv,
                builtins,
                macroStepLimit,
                state,
                inlineCompileTimeCalls,
              ),
            ],
            item.loc,
          ),
        ),
      );
      continue;
    }

    items.push(item);
  }

  return copySourceTrace(expr, list(items, expr.loc));
}

function expandMatch(
  expr: SExpr & { _tag: "List" },
  macroEnv: Env,
  builtins: Record<string, BuiltinFn>,
  macroStepLimit: number,
  state: ExpandState,
  inlineCompileTimeCalls: boolean,
): SExpr {
  if (expr.items.length < 4) {
    return expr;
  }

  const items: SExpr[] = [
    expr.items[0]!,
    expandExpr(expr.items[1]!, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
  ];

  for (let i = 2; i < expr.items.length; i += 2) {
    items.push(expr.items[i]!);
    if (i + 1 < expr.items.length) {
      items.push(
        expandExpr(
          expr.items[i + 1]!,
          macroEnv,
          builtins,
          macroStepLimit,
          state,
          inlineCompileTimeCalls,
        ),
      );
    }
  }

  return copySourceTrace(expr, list(items, expr.loc));
}

function expandFn(
  expr: SExpr & { _tag: "List" },
  macroEnv: Env,
  builtins: Record<string, BuiltinFn>,
  macroStepLimit: number,
  state: ExpandState,
  inlineCompileTimeCalls: boolean,
): SExpr {
  if (expr.items.length < 3) {
    return expr;
  }

  const paramsExpr = expr.items[1]!;
  if (paramsExpr._tag !== "Vector") {
    return expr;
  }

  const params: SExpr[] = [];
  const destructureBindings: SExpr[] = [];

  for (let i = 0; i < paramsExpr.items.length; i++) {
    const param = paramsExpr.items[i]!;
    if (param._tag === "Sym" && param.name === "&") {
      params.push(param);
      if (i + 1 < paramsExpr.items.length) {
        params.push(paramsExpr.items[i + 1]!);
      }
      for (let j = i + 2; j < paramsExpr.items.length; j++) {
        params.push(paramsExpr.items[j]!);
      }
      break;
    }

    if (param._tag === "Sym") {
      params.push(param);
      continue;
    }

    if (param._tag === "Map" || param._tag === "Vector") {
      const placeholder = freshBinding("destructure", param.loc, state);
      params.push(placeholder);
      if (param._tag === "Map") {
        expandMapDestructure(param, placeholder, expr.loc, destructureBindings, state);
      } else {
        expandSeqDestructure(param, placeholder, expr.loc, destructureBindings, state);
      }
      continue;
    }

    params.push(param);
  }

  const bodyForms = expr.items
    .slice(2)
    .map((item) =>
      expandExpr(item, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
    );

  let body =
    bodyForms.length === 1 ? bodyForms[0]! : list([sym("do", expr.loc), ...bodyForms], expr.loc);

  if (destructureBindings.length > 0) {
    body = list([sym("let", expr.loc), vector(destructureBindings, expr.loc), body], expr.loc);
  }

  return copySourceTrace(
    expr,
    list([sym("fn", expr.loc), vector(params, paramsExpr.loc), body], expr.loc),
  );
}

function expandLet(
  expr: SExpr & { _tag: "List" },
  macroEnv: Env,
  builtins: Record<string, BuiltinFn>,
  macroStepLimit: number,
  state: ExpandState,
  inlineCompileTimeCalls: boolean,
): SExpr {
  if (expr.items.length < 3) {
    return expr;
  }

  const bindingsExpr = expr.items[1]!;
  if (bindingsExpr._tag !== "Vector") {
    return expr;
  }

  const normalizedBindings: SExpr[] = [];

  for (let i = 0; i < bindingsExpr.items.length; i += 2) {
    const binding = bindingsExpr.items[i];
    const valueExpr = bindingsExpr.items[i + 1];
    if (!binding || !valueExpr) {
      break;
    }

    const expandedValue = expandExpr(
      valueExpr,
      macroEnv,
      builtins,
      macroStepLimit,
      state,
      inlineCompileTimeCalls,
    );

    if (binding._tag === "Sym") {
      normalizedBindings.push(binding, expandedValue);
      continue;
    }

    if (binding._tag === "Map" || binding._tag === "Vector") {
      const placeholder = freshBinding("destructure_let", binding.loc, state);
      normalizedBindings.push(placeholder, expandedValue);
      if (binding._tag === "Map") {
        expandMapDestructure(binding, placeholder, expr.loc, normalizedBindings, state);
      } else {
        expandSeqDestructure(binding, placeholder, expr.loc, normalizedBindings, state);
      }
      continue;
    }

    normalizedBindings.push(binding, expandedValue);
  }

  return copySourceTrace(
    expr,
    list(
      [
        sym("let", expr.loc),
        vector(normalizedBindings, bindingsExpr.loc),
        ...expr.items
          .slice(2)
          .map((item) =>
            expandExpr(item, macroEnv, builtins, macroStepLimit, state, inlineCompileTimeCalls),
          ),
      ],
      expr.loc,
    ),
  );
}

function tryInlineCompileTimeCall(
  expr: SExpr & { _tag: "List" },
  env: Env,
  builtins: Record<string, BuiltinFn>,
  stepLimit: number,
  gensym: GensymCounter,
): SExpr | null {
  const head = expr.items[0];
  if (head?._tag !== "Sym") {
    return null;
  }

  const binding = env.lookup(head.name);
  if (binding !== undefined && isKMacro(binding)) {
    return null;
  }

  if (!(head.name in builtins) && binding === undefined) {
    return null;
  }

  try {
    const result = Effect.runSync(
      evaluateCompileTimeExprs([expr], {
        stepLimit,
        builtins,
        env,
      }).pipe(Effect.provideService(GensymScope, gensym)),
    ).value;

    return isKSExpr(result) ? result.expr : kValueToSExpr(result);
  } catch {
    return null;
  }
}

function expandMapDestructure(
  mapExpr: SExpr & { _tag: "Map" },
  placeholder: SExpr,
  loc: Loc,
  bindings: SExpr[],
  state: ExpandState,
): void {
  for (const [k, v] of mapExpr.pairs) {
    if (k._tag === "Sym" && k.name === ":keys" && v._tag === "Vector") {
      for (const key of v.items) {
        if (key._tag !== "Sym") {
          continue;
        }

        bindDestructurePattern(
          key,
          list([sym("get", loc), placeholder, sym(`:${key.name}`, key.loc)], loc),
          loc,
          bindings,
          state,
        );
      }
      continue;
    }

    if (k._tag === "Sym" && k.name === ":as" && v._tag === "Sym") {
      bindings.push(copySourceTrace(v, sym(v.name, v.loc)));
      bindings.push(placeholder);
      continue;
    }

    bindDestructurePattern(v, list([sym("get", loc), placeholder, k], loc), loc, bindings, state);
  }
}

function expandSeqDestructure(
  vecExpr: SExpr & { _tag: "Vector" },
  placeholder: SExpr,
  loc: Loc,
  bindings: SExpr[],
  state: ExpandState,
): void {
  let restIndex = -1;

  for (let i = 0; i < vecExpr.items.length; i++) {
    const item = vecExpr.items[i]!;
    if (item._tag === "Sym" && item.name === "&") {
      restIndex = i;
      break;
    }

    bindDestructurePattern(
      item,
      list([sym("nth", loc), placeholder, { _tag: "Num", value: i, loc }], loc),
      loc,
      bindings,
      state,
    );
  }

  if (restIndex >= 0 && restIndex + 1 < vecExpr.items.length) {
    let restExpr: SExpr = placeholder;
    for (let i = 0; i < restIndex; i++) {
      restExpr = list([sym("rest", loc), restExpr], loc);
    }
    bindDestructurePattern(vecExpr.items[restIndex + 1]!, restExpr, loc, bindings, state);
  }
}

function bindDestructurePattern(
  pattern: SExpr,
  valueExpr: SExpr,
  loc: Loc,
  bindings: SExpr[],
  state: ExpandState,
): void {
  switch (pattern._tag) {
    case "Sym":
      bindings.push(copySourceTrace(pattern, sym(pattern.name, pattern.loc)));
      bindings.push(valueExpr);
      return;
    case "Map": {
      const placeholder = freshBinding("destructure_map", pattern.loc, state);
      bindings.push(placeholder, valueExpr);
      expandMapDestructure(pattern, placeholder, loc, bindings, state);
      return;
    }
    case "Vector": {
      const placeholder = freshBinding("destructure_seq", pattern.loc, state);
      bindings.push(placeholder, valueExpr);
      expandSeqDestructure(pattern, placeholder, loc, bindings, state);
      return;
    }
    default:
      return;
  }
}

/**
 * One macro call, expanded once: hygiene, provenance, and core normalization,
 * without expanding the result. Undefined when the macro declines the call.
 */
function expandMacroCall(
  expr: SExpr & { readonly _tag: "List" },
  binding: KMacro,
  builtins: Record<string, BuiltinFn>,
  _macroStepLimit: number,
  state: ExpandState,
  normalize = true,
): SExpr | undefined {
  const args = expr.items.slice(1);
  const result = evaluateMacro(binding, args, builtins, state, sourceLocOf(expr));
  if (declinesCall(expr.items[0]!, args, result)) return undefined;
  const hygienic = binding.name.includes("__forma_") ? hygienicExpansion(result, args, state) : result;
  const expanded = markExpansion(expr, hygienic, args);
  tagExpandedExpr(expanded, { macroName: binding.name, loc: sourceLocOf(expr) }, args);
  return normalize ? normalizeCoreProgram([expanded])[0]! : expanded;
}

export interface ExpandOnceResult {
  /** The macro that ran. */
  readonly macro: string;
  readonly expr: SExpr;
}

/**
 * Expand `expr` once if it is a call to a macro in `macroEnv`, as one step of
 * {@link expandProgramSync} does; the result's own macro calls stay unexpanded.
 * Returns `undefined` when `expr` is not a macro call or the macro declines it.
 */
export function expandMacroOnce(
  expr: SExpr,
  macroEnv: Env,
  options: {
    readonly builtins?: Record<string, BuiltinFn>;
    readonly macroStepLimit?: number;
    readonly gensym?: GensymCounter;
    /** Apply core normalization to the result (default). Effect programs normalize with their own surface. */
    readonly normalize?: boolean;
  } = {},
): ExpandOnceResult | undefined {
  if (expr._tag !== "List" || expr.items[0]?._tag !== "Sym") return undefined;
  const binding = macroEnv.lookup(expr.items[0].name);
  if (binding === undefined || !isKMacro(binding)) return undefined;
  const maxExpansionSteps = options.macroStepLimit ?? DEFAULT_MACRO_STEP_LIMIT;
  const state: ExpandState = {
    bindingCounter: 0,
    gensym: options.gensym ?? { next: 0 },
    expansionSteps: 0,
    maxExpansionSteps,
    cumulative: false,
  };
  const expanded = expandMacroCall(expr, binding, options.builtins ?? defaultBuiltins, maxExpansionSteps, state, options.normalize ?? true);
  return expanded === undefined ? undefined : { macro: binding.name, expr: expanded };
}

function evaluateMacro(
  macro: KMacro,
  argExprs: readonly SExpr[],
  builtins: Record<string, BuiltinFn>,
  state: ExpandState,
  call?: Loc,
): SExpr {
  const remaining = checkExpansionBudget(state, call);
  if (macro.restParam) {
    if (argExprs.length < macro.params.length) {
      throw new ArityError({
        name: macro.name,
        expected: `${macro.params.length}+`,
        got: argExprs.length,
      });
    }
  } else if (argExprs.length !== macro.params.length) {
    throw new ArityError({
      name: macro.name,
      expected: macro.params.length,
      got: argExprs.length,
    });
  }

  const bindings: Record<string, KValue> = {};
  for (let i = 0; i < macro.params.length; i++) {
    bindings[macro.params[i]!] = { _tag: "KSExpr", expr: argExprs[i]! };
  }

  if (macro.restParam) {
    bindings[macro.restParam] = argExprs
      .slice(macro.params.length)
      .map((expr) => ({ _tag: "KSExpr", expr }) satisfies KValue);
  }

  const macroEnv = macro.closure.extend(bindings);
  let evaluated;
  try {
    evaluated = Effect.runSync(
      evaluateCompileTimeExprs([macro.body], {
        stepLimit: remaining,
        builtins,
        env: macroEnv,
      }).pipe(
        Effect.provideService(GensymScope, state.gensym),
        // A library macro's own source means nothing to its caller: report a
        // failure inside it at the call, unless it names the caller's syntax.
        Effect.mapError((error) =>
          call && error.loc && error.loc.sourceId !== call.sourceId
            ? withKernelSourceTrace(error, { loc: call, macroOrigins: [{ macroName: authorNames(macro.name), loc: call }] })
            : error,
        ),
      ),
    );
  } catch (error) {
    if (state.cumulative && isStepLimitError(error)) {
      throw expansionLimitError(state.maxExpansionSteps, state.maxExpansionSteps + 1, call);
    }
    throw error;
  }

  recordExpansionSteps(state, evaluated.steps, call);

  const result = evaluated.value;
  return isKSExpr(result) ? result.expr : kValueToSExpr(result);
}

function isTopLevelDefMacro(expr: SExpr): expr is SExpr & { _tag: "List" } {
  return (
    expr._tag === "List" &&
    expr.items.length >= 4 &&
    expr.items[0]?._tag === "Sym" &&
    expr.items[0].name === "__macro"
  );
}

/** Freshen template binders while retaining the lexical context of caller syntax. */
function hygienicExpansion(
  expression: SExpr,
  args: readonly SExpr[],
  state: ExpandState,
): SExpr {
  const authored = new Set<SExpr>();
  const collect = (e: SExpr): void => {
    authored.add(e);
    if (e._tag === "List" || e._tag === "Vector") e.items.forEach(collect);
    else if (e._tag === "Map")
      e.pairs.forEach(([k, v]) => {
        collect(k);
        collect(v);
      });
  };
  args.forEach(collect);
  const caller = (e: SExpr) =>
    authored.has(e) ||
    sourceOriginsOf(e).some((origin) => authored.has(origin));
  const walk = (e: SExpr, bindings: ReadonlyMap<string, string>): SExpr => {
    if (caller(e)) return e;
    if (e._tag === "Sym")
      return bindings.has(e.name)
        ? copySourceTrace(e, { ...e, name: bindings.get(e.name)! })
        : e;
    if (e._tag === "Map")
      return copySourceTrace(e, {
        ...e,
        pairs: e.pairs.map(
          ([k, v]) => [walk(k, bindings), walk(v, bindings)] as const,
        ),
      });
    if (e._tag !== "List" && e._tag !== "Vector") return e;
    const bind = (pattern: SExpr, local: Map<string, string>): SExpr => {
      if (caller(pattern)) return pattern;
      if (pattern._tag === "Sym") {
        if (pattern.name === "&" || pattern.name === "...") return pattern;
        const fresh = `macro__forma_local_${state.bindingCounter++}`;
        local.set(pattern.name, fresh);
        return copySourceTrace(pattern, { ...pattern, name: fresh });
      }
      if (pattern._tag === "Vector")
        return { ...pattern, items: pattern.items.map((p) => bind(p, local)) };
      if (pattern._tag === "Map")
        return {
          ...pattern,
          pairs: pattern.pairs.map(([k, v]) => [k, bind(v, local)] as const),
        };
      return pattern;
    };
    if (e._tag === "List" && e.items[0]?._tag === "Sym") {
      const head = e.items[0].name;
      if (head === "quote" || head === "quasiquote") return e;
      if (head === "fn" && e.items[1]?._tag === "Vector") {
        const local = new Map(bindings),
          params = bind(e.items[1], local);
        return copySourceTrace(e, {
          ...e,
          items: [
            e.items[0],
            params,
            ...e.items.slice(2).map((v) => walk(v, local)),
          ],
        });
      }
      if (head === "let" && e.items[1]?._tag === "Vector") {
        const local = new Map(bindings),
          pairs: SExpr[] = [];
        for (let i = 0; i + 1 < e.items[1].items.length; i += 2) {
          const value = walk(e.items[1].items[i + 1]!, local);
          pairs.push(bind(e.items[1].items[i]!, local), value);
        }
        return copySourceTrace(e, {
          ...e,
          items: [
            e.items[0],
            { ...e.items[1], items: pairs },
            ...e.items.slice(2).map((v) => walk(v, local)),
          ],
        });
      }
    }
    return copySourceTrace(e, {
      ...e,
      items: e.items.map((v) => walk(v, bindings)),
    });
  };
  return walk(expression, new Map());
}
