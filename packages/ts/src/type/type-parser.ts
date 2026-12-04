import { isFloatLiteral } from "../reader/types.js";
import { mapKey } from "../evaluator/types.js";
/**
 * Type expression parsing — standalone, no dependency on the lower dispatch.
 */
import type { SExpr } from "../reader/index.js";
import type { TypeExpr, TEMatchArm } from "./core-expr.js";
import { TESym, TEFun, TEApp, TERow, TEMatch } from "./core-expr.js";
import { InferenceError } from "./errors.js";
import { spanOf } from "./lower-core.js";
import { parseVariantTypeExpr } from "./variant.js";

function parseEffectTypeSet(expr: SExpr, setName: "ErrorSet" | "RequirementSet"): TypeExpr {
  if (expr._tag !== "Vector") {
    throw new InferenceError({
      message:
        setName === "ErrorSet"
          ? "ErrorSet entries must be written as a vector."
          : "RequirementSet entries must be written as a vector.",
    });
  }

  return TEApp(
    spanOf(expr),
    TESym(spanOf(expr), setName),
    expr.items.map((item) => {
      if (item._tag !== "Sym" || item.name.startsWith(":")) {
        throw new InferenceError({
          message:
            setName === "ErrorSet"
              ? "Effect error entries must be type symbols."
              : "Effect requirement entries must be service or capability symbols.",
        });
      }
      return TESym(spanOf(item), item.name);
    }),
  );
}

let _allowNullaryFnType = false;
export function setAllowNullaryFnType(allow: boolean): boolean {
  const prev = _allowNullaryFnType;
  _allowNullaryFnType = allow;
  return prev;
}

/**
 * Parse a type expression from SExpr.
 *
 * Supported forms:
 *   Int, Float, Bool, String, Unit, a, b
 *                               -> TESym (type constants or variables)
 *   (-> A B C)                  -> TEFun (function type, last is return)
 *   (List A), (Map K V)         -> TEApp (type application)
 *   [(name String)]             -> TERow (closed record)
 *   [(name String) ...]         -> TERow (open record with synthetic row variable)
 *   {:name String :age Int}        -> TERow (legacy closed record)
 *   {:name Str :* r}            -> TERow (legacy open record with row variable)
 */
export function parseTypeExpr(expr: SExpr): TypeExpr {
  try { return parseTypeExprInner(expr); }
  catch (error) {
    if (!(error instanceof InferenceError)) throw error;
    throw new InferenceError({message:error.message,
      origin:error.origin ?? {nodeId:`type:${expr.loc.start}`, kind:"type-expression", span:spanOf(expr)},
      details:{code:"lower/type-expression",...error.details}});
  }
}
function parseTypeExprInner(expr: SExpr): TypeExpr {
  const span = spanOf(expr);

  switch (expr._tag) {
    case "Sym":
      if (expr.name === "Number" || expr.name === "Num") throw new InferenceError({message: `${expr.name} is no longer supported. Use Int or Float.`});
      return TESym(span, expr.name);

    case "List": {
      const items = expr.items;
      if (items.length === 0) {
        throw new InferenceError({ message: "Empty type expression" });
      }

      const head = items[0]!;
      if (head._tag !== "Sym") {
        throw new InferenceError({ message: "Type expression must start with a symbol" });
      }

      if (head.name === "Pick" || head.name === "Omit" || head.name === "Merge") {
        const fail = (message: string, at: SExpr = expr): never => {
          throw new InferenceError({
            message,
            origin: { nodeId: `row-operation:${at.loc.start}`, span: spanOf(at), kind: "row-operation" },
            details: { code: "typecheck/row-operation" },
          });
        };
        if (items.length !== 3) fail(`${head.name} expects two arguments`);
        if (head.name === "Merge") return {
          _tag: "TERowOp", span, op: head.name,
          operands: items.slice(1).map(parseTypeExpr), keys: [],
        };
        const keys = items[2]!;
        if (keys._tag !== "Vector") return fail(`${head.name} field names must be a vector of keywords`, keys);
        const seen = new Set<string>();
        return {
          _tag: "TERowOp", span, op: head.name, operands: [parseTypeExpr(items[1]!)],
          keys: keys.items.map(key => {
            if (key._tag !== "Sym" || !key.name.startsWith(":")) return fail(`${head.name} field names must be keywords`, key);
            if (seen.has(key.name)) fail(`Duplicate ${head.name} field ${key.name}`, key);
            seen.add(key.name);
            return { label: key.name, span: spanOf(key) };
          }),
        };
      }

      // Structural polymorphic variant: (Variant (NotFound {:id String}) Ok & e)
      if (head.name === "Variant") {
        return parseVariantTypeExpr(expr, span, parseTypeExpr);
      }

      // Intersection type: (& A B ...) or (Intersect A B ...)
      if (head.name === "&" || head.name === "Intersect") {
        if (items.length < 3) {
          throw new InferenceError({
            message: `${head.name} requires at least two members`,
            origin: { nodeId: `type:${span.start}`, kind: "type-expression", span },
            details: { code: "lower/type-expression" },
          });
        }
        return TEApp(span, TESym(spanOf(head), "Intersect"), items.slice(1).map(parseTypeExpr));
      }

      // Function type: (-> A B C) or dependent Pi type (-> [k (Union :a :b)] (match k ...))
      if (head.name === "->") {
        if (items.length < (_allowNullaryFnType ? 2 : 3)) {
          throw new InferenceError({ message: "(-> ...) requires at least 2 type arguments" });
        }

        const params: TypeExpr[] = [];
        const paramNames: (string | undefined)[] = [];
        const seenDepNames = new Set<string>();
        for (const item of items.slice(1, -1)) {
          if (item._tag === "Vector" && !(item.items.length === 0 || item.items[0]?._tag === "List")) {
            const binder = item.items[0];
            const binderType = item.items[1];
            if (
              item.items.length !== 2 ||
              binder?._tag !== "Sym" ||
              binder.name.startsWith(":") ||
              !/^[a-z]/.test(binder.name) ||
              !binderType
            ) {
              throw new InferenceError({
                message: "Dependent parameter binder must be [name Type] with a lowercase parameter name",
                origin: { nodeId: `type:${item.loc.start}`, kind: "type-expression", span: spanOf(item) },
                details: { code: "typecheck/pi-type" },
              });
            }
            if (seenDepNames.has(binder.name)) {
              throw new InferenceError({
                message: `Duplicate dependent parameter '${binder.name}'`,
                origin: { nodeId: `type:${binder.loc.start}`, kind: "type-expression", span: spanOf(binder) },
                details: { code: "typecheck/pi-type" },
              });
            }
            seenDepNames.add(binder.name);
            params.push(parseTypeExpr(binderType));
            paramNames.push(binder.name);
          } else {
            params.push(parseTypeExpr(item));
            paramNames.push(undefined);
          }
        }
        const ret = parseTypeExpr(items[items.length - 1]!);
        return TEFun(span, params, ret, paramNames);
      }

      // Type-level match on a dependent parameter: (match var pat1 Type1 pat2 Type2 ...)
      if (head.name === "match") {
        if (items.length < 4 || (items.length - 2) % 2 !== 0) {
          throw new InferenceError({
            message: "Type-level match expects (match var pat1 Type1 ...)",
            origin: { nodeId: `type:${expr.loc.start}`, kind: "type-expression", span },
            details: { code: "typecheck/pi-type" },
          });
        }
        const varExpr = items[1]!;
        if (varExpr._tag !== "Sym" || varExpr.name.startsWith(":") || !/^[a-z]/.test(varExpr.name)) {
          throw new InferenceError({
            message: "Type-level match scrutinee must be a lowercase dependent parameter name",
            origin: { nodeId: `type:${varExpr.loc.start}`, kind: "type-expression", span: spanOf(varExpr) },
            details: { code: "typecheck/pi-type" },
          });
        }
        const arms: TEMatchArm[] = [];
        for (let i = 2; i < items.length; i += 2) {
          const patExpr = items[i]!;
          const typeExpr = items[i + 1]!;
          let pattern: string | undefined;
          if (patExpr._tag === "Sym" && (patExpr.name === "_" || patExpr.name.startsWith(":"))) {
            pattern = patExpr.name;
          } else if (patExpr._tag === "Str" || patExpr._tag === "Bool") {
            pattern = JSON.stringify(patExpr.value);
          } else if (patExpr._tag === "Num") {
            pattern = isFloatLiteral(patExpr) && Number.isInteger(patExpr.value)
              ? `${patExpr.value}.0`
              : String(patExpr.value);
          }
          if (!pattern) {
            throw new InferenceError({
              message: "Type-level match pattern must be a literal or _",
              origin: { nodeId: `type:${patExpr.loc.start}`, kind: "type-expression", span: spanOf(patExpr) },
              details: { code: "typecheck/pi-type" },
            });
          }
          arms.push({
            pattern,
            type: parseTypeExpr(typeExpr),
            span: spanOf(patExpr),
          });
        }
        return TEMatch(span, varExpr.name, arms);
      }

      if (head.name === "->!") {
        throw new InferenceError({
          message:
            "Legacy algebraic effect function type '->!' is no longer supported; use (Effect Success [Errors...] [Requirements...]).",
        });
      }

      // Operational Effect type: (Effect Success [Errors...] [Requirements...])
      if (head.name === "Effect") {
        if (items.length < 2 || items.length > 4) {
          throw new InferenceError({
            message: "Effect type expects success and optional error and requirement vectors.",
          });
        }

        return TEApp(span, TESym(spanOf(head), "Effect"), [
          parseTypeExpr(items[1]!),
          parseEffectTypeSet(items[2] ?? { _tag: "Vector", items: [], loc: expr.loc }, "ErrorSet"),
          parseEffectTypeSet(items[3] ?? { _tag: "Vector", items: [], loc: expr.loc }, "RequirementSet"),
        ]);
      }

      // Operational Stream type: (Stream Item [Errors...] [Requirements...])
      if (head.name === "Stream") {
        if (items.length < 2 || items.length > 4) {
          throw new InferenceError({
            message: "Stream type expects item and optional error and requirement vectors.",
          });
        }

        return TEApp(span, TESym(spanOf(head), "Stream"), [
          parseTypeExpr(items[1]!),
          parseEffectTypeSet(items[2] ?? { _tag: "Vector", items: [], loc: expr.loc }, "ErrorSet"),
          parseEffectTypeSet(items[3] ?? { _tag: "Vector", items: [], loc: expr.loc }, "RequirementSet"),
        ]);
      }

      // Operational Fiber type: (Fiber Success [Errors...])
      if (head.name === "Fiber") {
        if (items.length < 2 || items.length > 3) {
          throw new InferenceError({
            message: "Fiber type expects success and optional error vector.",
          });
        }

        return TEApp(span, TESym(spanOf(head), "Fiber"), [
          parseTypeExpr(items[1]!),
          parseEffectTypeSet(items[2] ?? { _tag: "Vector", items: [], loc: expr.loc }, "ErrorSet"),
        ]);
      }

      // Operational Layer type: (Layer [Provides...] [Errors...] [Requirements...])
      if (head.name === "Layer") {
        if (items.length < 2 || items.length > 4) {
          throw new InferenceError({
            message: "Layer type expects provides vector and optional error and requirement vectors.",
          });
        }

        return TEApp(span, TESym(spanOf(head), "Layer"), [
          parseEffectTypeSet(items[1]!, "RequirementSet"),
          parseEffectTypeSet(items[2] ?? { _tag: "Vector", items: [], loc: expr.loc }, "ErrorSet"),
          parseEffectTypeSet(items[3] ?? { _tag: "Vector", items: [], loc: expr.loc }, "RequirementSet"),
        ]);
      }

      // Typed macro expression constructor: (Expr T)
      if (head.name === "Expr") {
        if (items.length !== 2) {
          throw new InferenceError({
            message: "Expr expects 1 type argument",
            origin: { nodeId: `type:${span.start}`, kind: "type-expression", span },
            details: { code: "typecheck/kind-mismatch" },
          });
        }
        return TEApp(span, TESym(spanOf(head), "Expr"), [parseTypeExpr(items[1]!)]);
      }

      // Type application: (List A), (Map K V)
      const con = parseTypeExpr(head);
      const args = items.slice(1).map(parseTypeExpr);
      return TEApp(span, con, args);
    }

    case "Vector": {
      const fields: { label: string; type: TypeExpr }[] = [];
      let tail: string | undefined;

      for (const item of expr.items) {
        if (item._tag === "Sym" && item.name === "...") {
          tail = `@row_${span.start}`;
          continue;
        }
        if (item._tag !== "List" || item.items.length !== 2 || item.items[0]!._tag !== "Sym") {
          throw new InferenceError({ message: "Record field must be (name Type)" });
        }
        const rawLabel = item.items[0]!.name;
        const label = rawLabel.startsWith(":") ? rawLabel : `:${rawLabel}`;
        fields.push({ label, type: parseTypeExpr(item.items[1]!) });
      }

      return TERow(span, fields, tail);
    }

    case "Map": {
      // Record type: {:name String :age Int} or {:name Str :* r}
      const fields: { label: string; type: TypeExpr }[] = [];
      let tail: string | undefined;

      for (const [k, v] of expr.pairs) {
        // Check for row variable tail: :* r
        if (k._tag === "Sym" && (k.name === ":*" || k.name === "&")) {
          if (v._tag !== "Sym") {
            throw new InferenceError({ message: "Row variable tail must be a symbol" });
          }
          tail = v.name;
          continue;
        }

        const label = k._tag === "Sym" ? k.name : k._tag === "Str" ? mapKey(k.value)! : "";
        if (!label) {
          throw new InferenceError({ message: "Record field label must be a symbol or string" });
        }
        fields.push({ label, type: parseTypeExpr(v) });
      }

      return TERow(span, fields, tail);
    }

    case "Set":
      throw new InferenceError({
        message: "Set literal not allowed in type expression.",
      });

    case "Num": return TESym(span, isFloatLiteral(expr) && Number.isInteger(expr.value) ? `${expr.value}.0` : String(expr.value));
    case "Str":
    case "Bool":
      return TESym(span,JSON.stringify(expr.value));

    case "Error":
      throw new InferenceError({ message: `Parse error in type: ${expr.message}` });
  }
}
