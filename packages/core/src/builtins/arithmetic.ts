import { Effect } from "effect";
import type { BuiltinFn, KValue } from "../evaluator/types.js";
import { asList, asNumber, asInt, isKFloat, KFloat, TypeCheckError } from "../evaluator/types.js";
import { ArityError, KernelTypeError } from "../diagnostic/errors.js";
import { sharedBuiltins, ZeroDivisorError } from "./shared.js";

const runShared = (name: string, args: readonly unknown[], intResult = false): number =>
  sharedBuiltins.get(name)!(args, intResult) as number;

function numericBuiltin(name: string, minimum: number, exact: number | undefined, compute: (args: readonly KValue[]) => KValue): BuiltinFn {
  return (args) => {
    if (args.length < minimum || exact !== undefined && args.length !== exact)
      return Effect.fail(new ArityError({ name, expected: exact ?? `${minimum}+`, got: args.length }));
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

function variadicNumeric(name: string, minimum: number): BuiltinFn {
  return numericBuiltin(name, minimum, undefined, (args) => {
    const float = args.some(isKFloat);
    const nums = args.map((arg) => asNumber(arg, name));
    const result = runShared(name, nums, !float);
    return float ? new KFloat(result) : result;
  });
}

export const add = variadicNumeric("+", 0);
export const mul = variadicNumeric("*", 0);
export const sub = variadicNumeric("-", 1);
export const div = numericBuiltin("/", 1, undefined, (args) => new KFloat(runShared("/", args.map((arg) => asNumber(arg, "/")))));
export const mod = numericBuiltin("mod", 2, 2, (args) => runShared("mod", [asInt(args[0]!, "mod"), asInt(args[1]!, "mod")], true));
export const quot = numericBuiltin("quot", 2, 2, (args) => {
  const left = asInt(args[0]!, "quot"), right = asInt(args[1]!, "quot");
  if (right === 0) throw new TypeCheckError("quot", "nonzero divisor", "0");
  return runShared("quot", [left, right], true);
});
export const sqrt = numericBuiltin("sqrt", 1, 1, (args) => new KFloat(runShared("sqrt", [asNumber(args[0]!, "sqrt")])));
export const abs = numericBuiltin("abs", 1, 1, (args) => {
  const float = isKFloat(args[0]);
  const result = runShared("abs", [asNumber(args[0]!, "abs")], !float);
  return float ? new KFloat(result) : result;
});
export const min = variadicNumeric("min", 1);
export const max = variadicNumeric("max", 1);
export const round = numericBuiltin("round", 1, 1, (args) => runShared("round", [asNumber(args[0]!, "round")], true));
export const ceil = numericBuiltin("ceil", 1, 1, (args) => runShared("ceil", [asNumber(args[0]!, "ceil")], true));
export const floor = numericBuiltin("floor", 1, 1, (args) => runShared("floor", [asNumber(args[0]!, "floor")], true));
export const sum = numericBuiltin("sum", 1, 1, (args) => {
  const list = asList(args[0]!, "sum");
  const float = list.some(isKFloat);
  const nums = list.map((item) => asNumber(item, "sum"));
  const result = runShared("sum", [nums], !float);
  return float ? new KFloat(result) : result;
});

export const arithmeticBuiltins: Record<string, BuiltinFn> = { "+": add, "-": sub, "*": mul, "/": div, mod, quot, sqrt, abs, min, max, round, ceil, floor, sum };
