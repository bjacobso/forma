import { Effect } from "effect";
import type { BuiltinFn, KValue } from "../evaluator/types.js";
import { asList, asNumber, asInt, isKFloat, KFloat, TypeCheckError } from "../evaluator/types.js";
import { ArityError, KernelTypeError } from "../diagnostic/errors.js";
import { sharedBuiltins, ZeroDivisorError } from "./shared.js";
import { acceptsArity, builtinSpecs } from "./spec.js";

const runShared = (name: string, args: readonly unknown[], intResult = false): number =>
  sharedBuiltins.get(name)!(args, intResult) as number;

function numericBuiltin(name: string, compute: (args: readonly KValue[]) => KValue): BuiltinFn {
  const { arity } = builtinSpecs.get(name)!;
  return (args) => {
    if (!acceptsArity(arity, args.length))
      return Effect.fail(new ArityError({ name, expected: typeof arity === "number" ? arity : `${arity.min}+`, got: args.length }));
    try { return Effect.succeed(compute(args)); }
    catch (error) {
      if (error instanceof TypeCheckError) {
        return Effect.fail(new KernelTypeError({ message: error.message, expected: error.expected, got: error.got }));
      }
      if (error instanceof RangeError) {
        return Effect.fail(new KernelTypeError({
          message: `${name}: ${error.message}`,
          expected: error instanceof ZeroDivisorError ? "nonzero divisor" : "Int in the safe integer range",
          got: error.message,
        }));
      }
      throw error;
    }
  };
}

function variadicNumeric(name: string): BuiltinFn {
  return numericBuiltin(name, (args) => {
    const float = args.some(isKFloat);
    const nums = args.map((arg) => asNumber(arg, name));
    const result = runShared(name, nums, !float);
    return float ? new KFloat(result) : result;
  });
}

export const add = variadicNumeric("+");
export const mul = variadicNumeric("*");
export const sub = variadicNumeric("-");
export const div = numericBuiltin("/", (args) => new KFloat(runShared("/", args.map((arg) => asNumber(arg, "/")))));
export const mod = numericBuiltin("mod", (args) => runShared("mod", [asInt(args[0]!, "mod"), asInt(args[1]!, "mod")], true));
export const quot = numericBuiltin("quot", (args) => runShared("quot", [asInt(args[0]!, "quot"), asInt(args[1]!, "quot")], true));
export const sqrt = numericBuiltin("sqrt", (args) => new KFloat(runShared("sqrt", [asNumber(args[0]!, "sqrt")])));
export const abs = numericBuiltin("abs", (args) => {
  const float = isKFloat(args[0]);
  const result = runShared("abs", [asNumber(args[0]!, "abs")], !float);
  return float ? new KFloat(result) : result;
});
export const min = variadicNumeric("min");
export const max = variadicNumeric("max");
export const round = numericBuiltin("round", (args) => runShared("round", [asNumber(args[0]!, "round")], true));
export const ceil = numericBuiltin("ceil", (args) => runShared("ceil", [asNumber(args[0]!, "ceil")], true));
export const floor = numericBuiltin("floor", (args) => runShared("floor", [asNumber(args[0]!, "floor")], true));
export const sum = numericBuiltin("sum", (args) => {
  const list = asList(args[0]!, "sum");
  const float = list.some(isKFloat);
  const nums = list.map((item) => asNumber(item, "sum"));
  const result = runShared("sum", [nums], !float);
  return float ? new KFloat(result) : result;
});

export const arithmeticBuiltins: Record<string, BuiltinFn> = { "+": add, "-": sub, "*": mul, "/": div, mod, quot, sqrt, abs, min, max, round, ceil, floor, sum };
