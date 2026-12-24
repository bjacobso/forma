import { authorNames } from "../diagnostic/diagnostic.js";
import { headSym, type SExpr } from "../reader/types.js";
import { flattenRow, type Scheme, type Type } from "../type/types.js";
import type { TypeEnv } from "../type/substitution.js";
import type { ResolvedModule } from "./graph.js";
/** Inference, rather than mandatory source annotations, supplies the target interface. */
export function inferredModuleSignatures(
  module: ResolvedModule,
  env: TypeEnv,
): readonly SExpr[] {
  const signed = new Set(
    module.expressions.flatMap((e) =>
      headSym(e) === ":" && e._tag === "List" && e.items[1]?._tag === "Sym"
        ? [e.items[1].name]
        : [],
    ),
  );
  return module.expressions.flatMap((e) => {
    if (
      headSym(e) !== "define" ||
      e._tag !== "List" ||
      e.items[1]?._tag !== "Sym" ||
      signed.has(e.items[1].name)
    )
      return [e];
    const scheme = env.get(e.items[1].name);
    if (!scheme)
      throw Object.assign(
        new Error(`No inferred interface for ${e.items[1].name}`),
        { loc: e.loc },
      );
    const signature = schemeSyntax(scheme, e);
    return [
      {
        ...e,
        items: [{ _tag: "Sym", name: ":", loc: e.loc }, e.items[1], signature],
      } as SExpr,
      e,
    ];
  });
}
export function schemeSyntax(scheme: Scheme, e: SExpr, target = true): SExpr {
  const sym = (name: string): SExpr => ({ _tag: "Sym", name, loc: e.loc });
  const list = (name: string, items: readonly SExpr[]): SExpr => ({
    _tag: "List",
    items: [sym(name), ...items],
    loc: e.loc,
  });
  const definedName = (): string => {
    const defined = e._tag === "List" ? e.items[1] : undefined;
    return defined?._tag === "Sym" ? authorNames(defined.name) : "This definition";
  };
  const quantified = new Set([
    ...scheme.tvars,
    ...scheme.rvars,
    ...scheme.evars,
  ]);
  const vars = new Map<string, string>();
  const numeric = new Set(scheme.constraints.flatMap(c => c.className === "$Numeric" ? c.args.flatMap(t => t._tag === "TVar" ? [t.id] : []) : []));
  const variable = (id: string): string => {
    if (!quantified.has(id)) return id;
    if (!vars.has(id)) vars.set(id, `a${vars.size}`);
    return vars.get(id)!;
  };
  const convert = (t: Type): SExpr => {
    switch (t._tag) {
      case "TVar":
        return numeric.has(t.id) ? list("Numeric", [sym(variable(t.id))]) : sym(variable(t.id));
      case "TCon":
        return sym(t.name);
      case "TFun": {
        const params: SExpr[] = [];
        let result: Type = t;
        while (result._tag === "TFun") {
          const argExpr = convert(result.arg);
          params.push(result.paramName ? { _tag: "Vector", items: [sym(result.paramName), argExpr], loc: e.loc } : argExpr);
          if (result.rest) {
            if (target)
              throw Object.assign(
                new Error(
                  `${definedName()} has an inferred variadic function type, which declarations and generated code cannot represent yet. Give it a signature with fixed parameters.`,
                ),
                { loc: e.loc },
              );
            params.push(sym("&"), convert(result.rest));
          }
          result = result.res;
        }
        return list("->", [...params, convert(result)]);
      }
      case "TVariadic":
        if (target)
          throw Object.assign(
            new Error(
              `${definedName()} has an inferred variadic function type, which declarations and generated code cannot represent yet. Give it a signature with fixed parameters.`,
            ),
            { loc: e.loc },
          );
        return list("->", [sym("&"), convert(t.rest), convert(t.res)]);
      case "TRow": {
        const { fields, tail } = flattenRow(t.row);
        if (target && tail._tag !== "REmpty")
          throw Object.assign(
            new Error(
              `${definedName()} has an inferred open record type, which declarations and generated code cannot represent yet. Give it a signature whose records list every field, such as (signature ${definedName()} (-> {:id String} Bool)).`,
            ),
            { loc: e.loc },
          );
        return {
          _tag: "Map",
          pairs: [
            ...[...fields]
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([name, type]) => [sym(name), convert(type)] as const),
            ...(tail._tag === "RVar"
              ? [[sym("&"), sym(variable(tail.id))] as const]
              : []),
          ],
          loc: e.loc,
        };
      }
      case "TVariant": {
        const { fields, tail } = flattenRow(t.row);
        const cases: SExpr[] = [...fields]
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([tag, type]) =>
            type._tag === "TCon" && type.name === "Unit"
              ? sym(tag)
              : list(tag, [convert(type)]),
          );
        if (tail._tag === "RVar") {
          cases.push(sym("&"), sym(variable(tail.id)));
        }
        return list("Variant", cases);
      }
      case "TMatch":
        return list("match", [
          sym(t.paramName),
          ...t.arms.flatMap((arm) => [sym(arm.pattern), convert(arm.type)]),
        ]);
      case "TApp": {
        const name = t.con._tag === "TCon" ? t.con.name : undefined;
        if (name === "Brand" && t.args[0]?._tag === "TCon")
          return sym(t.args[0].name);
        if (
          name === "Effect" ||
          name === "Stream" ||
          name === "Layer" ||
          name === "Fiber"
        )
          return list(
            name,
            t.args.map((a) =>
              a._tag === "TApp" &&
              a.con._tag === "TCon" &&
              ["ErrorSet", "RequirementSet"].includes(a.con.name)
                ? { _tag: "Vector", items: a.args.map(convert), loc: e.loc }
                : convert(a),
            ),
          );
        return {
          _tag: "List",
          items: [convert(t.con), ...t.args.map(convert)],
          loc: e.loc,
        };
      }
    }
  };
  const type = convert(scheme.type);
  // HM represents a zero-argument lambda with Unit as its input.
  const value = e._tag === "List" ? e.items[2] : undefined;
  const zero =
    (value?._tag === "Vector" && value.items.length === 0) ||
    (value &&
      headSym(value) === "fn" &&
      value?._tag === "List" &&
      value.items[1]?._tag === "Vector" &&
      value.items[1].items.length === 0);
  return zero && type._tag === "List" && headSym(type) === "->"
    ? { ...type, items: [type.items[0]!, ...type.items.slice(2)] }
    : type;
}
