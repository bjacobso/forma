import { Effect } from "effect";
import type { BuiltinFn } from "../evaluator/types.js";
import { asNumber } from "../evaluator/types.js";
import { ArityError } from "../diagnostic/errors.js";
import { sharedBuiltins } from "./shared.js";

const binaryCompare = (op: "<" | ">" | "<=" | ">="): BuiltinFn => (args) => {
  if (args.length !== 2)
    return Effect.fail(new ArityError({ name: op, expected: 2, got: args.length }));
  return Effect.succeed(sharedBuiltins.get(op)!([asNumber(args[0]!, op), asNumber(args[1]!, op)]) as boolean);
};

export const eq: BuiltinFn = (args) => {
  if (args.length < 2)
    return Effect.fail(new ArityError({ name: "=", expected: "2+", got: args.length }));
  return Effect.succeed(sharedBuiltins.get("=")!(args) as boolean);
};

export const neq: BuiltinFn = (args) => {
  if (args.length !== 2)
    return Effect.fail(new ArityError({ name: "!=", expected: 2, got: args.length }));
  return Effect.succeed(sharedBuiltins.get("!=")!(args) as boolean);
};

export const lt: BuiltinFn = binaryCompare("<");
export const gt: BuiltinFn = binaryCompare(">");
export const lte: BuiltinFn = binaryCompare("<=");
export const gte: BuiltinFn = binaryCompare(">=");

export const comparisonBuiltins: Record<string, BuiltinFn> = {
  "=": eq,
  "!=": neq,
  "<": lt,
  ">": gt,
  "<=": lte,
  ">=": gte,
};
