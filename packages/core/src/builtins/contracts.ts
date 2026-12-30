/** Public availability view. Special forms and intrinsics aren't function registrations. */
import type { BuiltinFn } from "../evaluator/types.js";
import type { Scheme } from "../type/types.js";
import { builtinArithmeticOperators, builtinEmissions, emissionView, type BuiltinEmission } from "../mechanics/checked-contract.js";
import { defaultBuiltins } from "./index.js";
import { builtinScheme } from "../type/builtin-schemes.js";
import { builtinSpecs, type BuiltinSpec, type BuiltinType } from "./spec.js";

export interface BuiltinContract {
  readonly runtime: boolean;
  readonly hm: boolean;
  readonly effect: boolean;
  readonly reason?: string;
  readonly checked?: string;
}

export interface ResolvedBuiltinContract extends BuiltinContract {
  readonly implementation: BuiltinFn | undefined;
  readonly scheme: Scheme | undefined;
  readonly lowering: readonly BuiltinEmission[] | string | undefined;
}

// Preserve the existing public descriptions of incomplete registrations.
function reason(spec: BuiltinSpec, runtime: boolean, hm: boolean, effect: boolean): string | undefined {
  if (runtime && hm && effect) return undefined;
  if (hm && runtime) return "Kernel or hook builtin; Effect uses its own syntax/constructors or has no pure lowering yet.";
  if (hm && spec.runtime.evaluator === "host") return "Host-provided declaration-hook operations, not default runtime functions.";
  if (hm && spec.runtime.evaluator === "hm-only") return "Legacy HM-only spelling: not supplied by the default runtime; recorded gap, not a checked-runtime guarantee.";
  if (hm) return "Constructor constants or normalized core syntax, not runtime function-registry entries.";
  if (effect && runtime) return "Legacy runtime/Effect operation; no core builtinScheme yet (checked via infer-collections / effectBuiltinScheme).";
  if (effect) return "Effect-only operation; uses generated JavaScript or the Effect library, not the default evaluator registry.";
  if (spec.checking === "expansion") return "Expansion-time syntax helpers, intentionally outside ordinary value checking and Effect lowering.";
  if (spec.checking === "schema") return "Runtime schema/metadata operations; descriptors and Effect schema syntax have separate checking paths.";
  return "Unchecked runtime operation or internal lowering helper; no ordinary HM scheme or Effect builtin entry yet.";
}

function checkedDisplay(type: BuiltinType, specialization: BuiltinSpec["checked"]): string {
  if (typeof type === "string") return type === "a" && specialization === "Float" ? "Float" : type;
  const [head, args] = "con" in type ? [type.con, type.args] : ["->", [...type.params, type.result]];
  return `(${head} ${args.map((item) => checkedDisplay(item, specialization)).join(" ")})`;
}

const contracts = new Map<string, ResolvedBuiltinContract>();
for (const [name, spec] of builtinSpecs) {
  const runtime = spec.runtime.evaluator === "default";
  const hm = spec.checking === "core";
  const lowering = builtinEmissions.get(name)?.map(plan => emissionView(plan, "contract")) ?? builtinArithmeticOperators.get(name);
  const effect = lowering !== undefined;
  if (!runtime && !hm && !effect) continue;
  const gap = reason(spec, runtime, hm, effect);
  contracts.set(name, {
    runtime, hm, effect, ...(gap && { reason: gap }),
    ...(spec.checked && { checked: checkedDisplay(spec.signature!, spec.checked) }),
    implementation: defaultBuiltins[name], scheme: builtinScheme(name), lowering,
  });
}
export const builtinContracts: ReadonlyMap<string, ResolvedBuiltinContract> = contracts;
