/** Target syntax for the strategies carried by checked builtin calls. */
import type { BuiltinStrategy } from "../builtins/spec.js";
import type { BuiltinEmitArg, BuiltinEmitContext } from "./checked-contract.js";

export const Precedence = {
  Arrow: 2,
  Conditional: 3,
  Or: 4,
  And: 5,
  Equality: 9,
  Relational: 10,
  Additive: 12,
  Multiplicative: 13,
  Unary: 15,
  Postfix: 20,
} as const;

/** An arrow function body; object literals need parentheses. */
export function arrowBody(code: string): string {
  return code.startsWith("{") ? `(${code})` : code;
}

export function builtinPrecedence(strategy: BuiltinStrategy): number | undefined {
  if (strategy.kind === "receiver" && strategy.sequence === "length" && strategy.testZero) return Precedence.Equality;
  if (strategy.kind === "helper" && strategy.helper === "mod") return Precedence.Multiplicative;
  if (strategy.kind !== "operator") return undefined;
  if (strategy.op === "not") return Precedence.Unary;
  return strategy.op === "/" ? Precedence.Multiplicative : Precedence.Relational;
}

const methods = {
  uppercase: "toUpperCase", lowercase: "toLowerCase", trim: "trim", "starts-with": "startsWith", "ends-with": "endsWith",
  split: "split", join: "join", map: "map", filter: "filter", any: "some", every: "every",
};

export function renderBuiltin(
  strategy: BuiltinStrategy, args: readonly BuiltinEmitArg[], context: BuiltinEmitContext,
): string {
  const arg = (index: number) => args[index]?.code ?? "undefined";
  const operand = (index: number, prec: number) => {
    const value = args[index];
    return value && value.prec < prec ? `(${value.code})` : arg(index);
  };
  const receiver = (index: number) => operand(index, Precedence.Postfix);
  const binary = (op: string, prec: number) => `${operand(0, prec)} ${op} ${operand(1, prec + 1)}`;
  switch (strategy.kind) {
    case "custom": {
      if (strategy.typescript === "lazy-default") {
        context.use("Option");
        return `Option.getOrElse(${arg(0)}, (): ${context.resultType()} => ${arrowBody(arg(1))})`;
      }
      const total = context.fresh("total");
      const value = context.fresh("item");
      return `${receiver(0)}.reduce((${total}, ${value}) => ${total} + ${value}, 0)`;
    }
    case "list": {
      if (strategy.operation === "copy-reverse") return `[...${receiver(0)}].reverse()`;
      const tail = strategy.operation === "concat" ? `...${receiver(1)}` : arg(1);
      return `[...${receiver(0)}, ${tail}]`;
    }
    case "optional": {
      context.use("Option");
      const value = strategy.operation === "first" ? `${receiver(0)}[0]` : `${receiver(1)}.find(${arg(0)})`;
      return `Option.fromUndefinedOr(${value})`;
    }
    case "reduce": return `${receiver(2)}.reduce<${context.resultType()}>(${arg(0)}, ${arg(1)})`;
    case "round": return `Math.floor(${arg(0)} + 0.5)`;
    case "receiver":
      if (strategy.sequence === "includes") return `${receiver(0)}.includes(${arg(1)})`;
      return `${receiver(0)}.length${strategy.testZero ? " === 0" : ""}`;
    case "operator": return strategy.op === "not"
      ? `!${operand(0, Precedence.Unary)}` : binary(strategy.op, builtinPrecedence(strategy)!);
    case "helper":
      // Preserve the historical raw lowering for clients of builtinContracts.
      // Checked programs always use the guarded helpers.
      return strategy.helper === "mod" ? binary("%", Precedence.Multiplicative)
        : `Math.trunc(${binary("/", Precedence.Multiplicative)})`;
    case "convert": return `String(${arg(0)})`;
    case "static": {
      if (strategy.module !== "Math") context.use(strategy.module);
      const name = strategy.module === "Option" ? (strategy.name === "is-some" ? "isSome" : "isNone") : strategy.name;
      const params = strategy.module === "Record" ? args.map((_, index) => arg(index)).join(", ") : arg(0);
      return `${strategy.module}.${name}(${params})`;
    }
    case "method": return `${receiver(strategy.receiver)}.${methods[strategy.operation]}(${strategy.args.map(arg).join(", ")})`;
  }
}
