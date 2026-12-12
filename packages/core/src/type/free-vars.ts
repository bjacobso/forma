/**
 * Binder-aware free term variable collection over lowered CoreExpr.
 *
 * Strictly operates in the term namespace:
 * - Excludes lexically bound variables (lambda params & rest params, sequential
 *   let / do! bindings, destructuring lowered to let bindings, match pattern
 *   binders, catch arm bindings, and layer setup/method binders).
 * - Ignores quoted forms, literals, record field labels, type annotations,
 *   type/class/service declarations, and error/constructor names.
 *
 * Browser-safe (no Node imports) and independent of `store/`.
 */
import type { SExpr } from "../reader/types.js";
import type { CoreExpr, Pattern } from "./core-expr.js";

/** Collect variable names bound by a data/variant pattern SExpr (mirrors `inferDataPattern`). */
function bindDataPattern(sexpr: SExpr, bind: (name: string) => void): void {
  switch (sexpr._tag) {
    case "Sym":
      if (sexpr.name !== "_" && sexpr.name !== "nil" && /^[a-z_$]/.test(sexpr.name)) {
        bind(sexpr.name);
      }
      return;
    case "Map":
      for (const [key, value] of sexpr.pairs) {
        if (key._tag === "Sym" && key.name === ":keys" && value._tag === "Vector") {
          for (const item of value.items) bindDataPattern(item, bind);
        } else {
          // Covers `:as binder` and `:field pattern` (keys themselves are never binders)
          bindDataPattern(value, bind);
        }
      }
      return;
    case "Vector":
      for (const item of sexpr.items) {
        if (item._tag === "Sym" && item.name === "&") continue;
        bindDataPattern(item, bind);
      }
      return;
    case "List":
      if (sexpr.items[0]?._tag === "Sym" && /^[A-Z]/.test(sexpr.items[0].name)) {
        for (let i = 1; i < sexpr.items.length; i++) {
          bindDataPattern(sexpr.items[i]!, bind);
        }
      }
      return;
    case "Num":
    case "Str":
    case "Bool":
    case "Set":
    case "Error":
      return;
  }
}

/** Collect variable names bound by a `Match` arm `Pattern`. */
function bindPattern(pattern: Pattern, bind: (name: string) => void): void {
  switch (pattern._tag) {
    case "PWild":
      return;
    case "PCon":
      for (const v of pattern.vars) {
        if (v !== "_") bind(v);
      }
      return;
    case "PVariant":
      if (pattern.payload) bindDataPattern(pattern.payload, bind);
      return;
    case "PData":
      bindDataPattern(pattern.syntax, bind);
      return;
  }
}

/**
 * Compute the set of free term variable names referenced by `expr`.
 *
 * When `filter` is provided, only free names present in `filter` are added to
 * the returned set.
 */
export function freeTermVars(expr: CoreExpr, filter?: ReadonlySet<string>): Set<string> {
  const free = new Set<string>();
  const bound = new Map<string, number>();
  const boundStack: string[] = [];

  const pushBound = (name: string): void => {
    boundStack.push(name);
    bound.set(name, (bound.get(name) ?? 0) + 1);
  };

  const popBoundTo = (savedLen: number): void => {
    while (boundStack.length > savedLen) {
      const name = boundStack.pop()!;
      const count = bound.get(name)!;
      if (count <= 1) {
        bound.delete(name);
      } else {
        bound.set(name, count - 1);
      }
    }
  };

  const visit = (node: CoreExpr): void => {
    switch (node._tag) {
      case "Lit":
        return;

      case "Var":
        if (!bound.has(node.name) && (filter === undefined || filter.has(node.name))) {
          free.add(node.name);
        }
        return;

      case "Lam": {
        const saved = boundStack.length;
        for (const p of node.params) pushBound(p.name);
        if (node.restParam) pushBound(node.restParam.name);
        visit(node.body);
        popBoundTo(saved);
        return;
      }

      case "App":
        visit(node.fn);
        for (const arg of node.args) visit(arg);
        return;

      case "Let":
      case "EffectDo": {
        const saved = boundStack.length;
        for (const b of node.bindings) {
          visit(b.expr);
          pushBound(b.name);
        }
        visit(node.body);
        popBoundTo(saved);
        return;
      }

      case "EffectFail":
        visit(node.payload);
        return;

      case "EffectCatch": {
        visit(node.body);
        const arms =
          node.arms.length > 0
            ? node.arms
            : [{ errorName: node.errorName, binding: node.binding, handler: node.handler }];
        for (const arm of arms) {
          const saved = boundStack.length;
          pushBound(arm.binding.name);
          visit(arm.handler);
          popBoundTo(saved);
        }
        return;
      }

      case "If":
        visit(node.cond);
        visit(node.then);
        visit(node.else_);
        return;

      case "Record":
        for (const field of node.fields) visit(field.value);
        return;

      case "Get":
        visit(node.record);
        if (node.key) visit(node.key);
        return;

      case "Def":
        visit(node.expr);
        return;

      case "Ascribe":
        visit(node.expr);
        return;

      case "DSLForm":
        for (const child of node.children) visit(child.expr);
        return;

      case "TypeDef":
      case "DefClass":
      case "DefService":
        return;

      case "Match": {
        visit(node.scrutinee);
        for (const arm of node.arms) {
          const saved = boundStack.length;
          bindPattern(arm.pattern, pushBound);
          visit(arm.body);
          popBoundTo(saved);
        }
        return;
      }

      case "Instance":
        for (const m of node.methods) visit(m.expr);
        return;

      case "DefLayer": {
        if (node.body.kind === "compose") {
          visit(node.body.expr);
          return;
        }
        const saved = boundStack.length;
        for (const step of node.body.setup) {
          visit(step.binding.expr);
          pushBound(step.binding.name);
        }
        for (const m of node.body.methods) {
          const mSaved = boundStack.length;
          for (const p of m.params ?? []) pushBound(p.name);
          visit(m.body);
          popBoundTo(mSaved);
        }
        popBoundTo(saved);
        return;
      }

      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  };

  visit(expr);
  return free;
}
