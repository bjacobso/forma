/** Instantiate the neutral vocabulary in the HM type algebra. */
import { builtinSpecs, type BuiltinType, type Variable } from "../builtins/spec.js";
import { Scheme, TApp, TCon, TVar, fnType, variadicFnType, type Type } from "./types.js";

export type BuiltinSchemeProvider = (name: string) => Scheme | undefined;

export function schemeFor(name: string, layer: "core" | "effect"): Scheme | undefined {
  const spec = builtinSpecs.get(name);
  if (spec?.checking !== layer || !spec.signature) return undefined;
  const { variables = {}, params, result, rest, constant, numeric } = spec.signature;
  const lower = (type: BuiltinType): Type => {
    if (typeof type === "string") {
      const id = variables[type as Variable];
      return id ? TVar(id) : TCon(type);
    }
    if ("con" in type) return TApp(TCon(type.con), type.args.map(lower));
    return fnType(type.params.map(lower), lower(type.result));
  };
  const body = constant ? lower(result)
    : rest ? variadicFnType(params.map(lower), lower(rest.type), lower(result))
    : fnType(params.map(lower), lower(result));
  // Only scalar operators propagate the alias marker. Sum and Duration
  // constructors have a Numeric constraint but don't use numeric call inference.
  const type = numeric && spec.call === "numeric" ? { ...body, numericOperator: name } : body;
  return Scheme(Object.values(variables), [], type, [],
    numeric ? [{ className: "$Numeric", args: [lower(numeric)] }] : []);
}

export const builtinScheme: BuiltinSchemeProvider = (name) => schemeFor(name, "core");
